// Seller agent: an HTTP API that answers unpaid calls with x402 v2 "402 Payment Required",
// verifies the escrow lock on-chain, does the work, and returns the result with a response hash.
import http from "http";
import { AddressInfo } from "net";
import { Contract, Provider, Signer } from "ethers";
import { ESCROW_ABI, JobStatus } from "./lib/abi";
import { requestHash, responseHash } from "./lib/mandate";
import {
  HEADER_REQUIRED,
  HEADER_RESPONSE,
  HEADER_SIGNATURE,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettlementResponse,
  X402_VERSION,
  decodeHeader,
  encodeHeader,
} from "./lib/x402";
import { ESCROW_SCHEME } from "./payments/onchainEscrow";
import type { Emit } from "./lib/events";

const MIN_DEADLINE_MARGIN_S = 10n;
const MAX_BODY_BYTES = 64 * 1024;

export class BadRequestError extends Error {}

export interface SellerOptions {
  id: string;
  name: string;
  description: string;
  path: string; // e.g. "/v1/summarize"
  capability: string;
  price: bigint; // atomic units of `token`
  priceLabel: string;
  payTo: string;
  token: string;
  tokenSymbol: string;
  escrow: string;
  chainId: bigint;
  provider: Provider;
  /** Payee wallet that commits the response hash on-chain (deliver) before revealing the result. */
  deliverer: Signer;
  hspAsset?: string; // official USDC for the HSP "exact" option
  timeoutSeconds: number;
  handler: (body: Record<string, unknown>) => Record<string, unknown>;
  shouldFail?: () => boolean; // demo switch: simulate an outage after payment
  emit?: Emit;
}

export interface RunningSeller {
  url: string;
  descriptorUrl: string;
  close: () => Promise<void>;
}

export function startSeller(opts: SellerOptions, port = 0, host = "127.0.0.1"): Promise<RunningSeller> {
  const escrow = new Contract(opts.escrow, ESCROW_ABI, opts.provider);
  const network = `eip155:${opts.chainId}`;
  const served = new Set<string>();
  let baseUrl = "";
  const emit = (runId: string, type: Parameters<Emit>[0]["type"], message: string, extra: Partial<Parameters<Emit>[0]> = {}) =>
    opts.emit?.({ type, runId, actor: `seller:${opts.id}`, message, ...extra });

  const requirementsFor = (rh: string): PaymentRequirements[] => {
    const accepts: PaymentRequirements[] = [
      {
        scheme: ESCROW_SCHEME,
        network,
        amount: opts.price.toString(),
        asset: opts.token,
        payTo: opts.payTo,
        maxTimeoutSeconds: opts.timeoutSeconds,
        extra: { escrow: opts.escrow, name: "Tollgate", version: "1", requestHash: rh, symbol: opts.tokenSymbol },
      },
    ];
    if (opts.hspAsset) {
      accepts.push({
        scheme: "exact",
        network,
        amount: opts.price.toString(),
        asset: opts.hspAsset,
        payTo: opts.payTo,
        maxTimeoutSeconds: 300,
        extra: { via: "hsp", symbol: "USDC", assetTransferMethod: "eip3009", description: opts.name },
      });
    }
    return accepts;
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", baseUrl);
    if (req.method === "GET" && url.pathname === "/.well-known/tollgate.json") {
      return json(res, 200, {
        id: opts.id,
        name: opts.name,
        description: opts.description,
        capability: opts.capability,
        resource: baseUrl + opts.path,
        payTo: opts.payTo,
        price: { amount: opts.price.toString(), label: opts.priceLabel, asset: opts.token, symbol: opts.tokenSymbol },
        network,
        schemes: requirementsFor("0x").map((a) => a.scheme),
      });
    }
    if (req.method !== "POST" || url.pathname !== opts.path) return json(res, 404, { error: "not found" });

    const runId = String(req.headers["x-tollgate-run"] ?? "-");
    const body = await readJson(req);
    const resource = { url: baseUrl + opts.path, description: opts.description, mimeType: "application/json" };
    const rh = requestHash(resource.url, body);
    try {
      opts.handler(body); // validate input before asking for money (handler is pure + cheap)
    } catch (err) {
      if (err instanceof BadRequestError) return json(res, 400, { error: err.message });
      throw err;
    }

    const header = req.headers[HEADER_SIGNATURE.toLowerCase()];
    if (!header) {
      const required: PaymentRequired = {
        x402Version: X402_VERSION,
        error: `${HEADER_SIGNATURE} header is required`,
        resource,
        accepts: requirementsFor(rh),
      };
      emit(runId, "payment-required", `402 Payment Required: ${opts.priceLabel} for ${opts.name}`, {
        data: { accepts: required.accepts.map((a) => ({ scheme: a.scheme, amount: a.amount, asset: a.asset })) },
      });
      res.setHeader(HEADER_REQUIRED, encodeHeader(required));
      return json(res, 402, required);
    }

    let payment: PaymentPayload<Record<string, string>>;
    try {
      payment = decodeHeader<PaymentPayload<Record<string, string>>>(String(header));
    } catch {
      return json(res, 400, { error: "malformed PAYMENT-SIGNATURE header" });
    }
    const verified = await verifyEscrowPayment(payment, rh);
    if (typeof verified === "string") {
      return json(res, 402, { x402Version: X402_VERSION, error: verified, resource, accepts: requirementsFor(rh) });
    }
    const jobId = payment.payload.jobId;
    if (served.has(jobId)) return json(res, 409, { error: "job already served" });
    served.add(jobId);
    emit(runId, "service-verified", `Escrow ${short(jobId)} verified on-chain (funds locked)`, { data: { jobId } });

    if (opts.shouldFail?.()) {
      emit(runId, "service-failed", `${opts.name} is down: no delivery proof, no response (buyer can cancel for a refund)`, { data: { jobId } });
      return json(res, 503, { error: "service temporarily unavailable" });
    }

    // Commit the response hash on-chain BEFORE revealing the result: once delivered, the buyer
    // cannot take the result and walk away with a timeout refund; it can only accept or dispute.
    const raw = JSON.stringify(opts.handler(body));
    const rhResp = responseHash(raw);
    const deliverTx = await escrow.connect(opts.deliverer).getFunction("deliver")(jobId, rhResp);
    await deliverTx.wait();
    emit(runId, "delivered", `Delivery proof committed on-chain (response ${short(rhResp)})`, {
      txHash: deliverTx.hash,
      data: { jobId, responseHash: rhResp },
    });
    const settlement: SettlementResponse = {
      success: true,
      network,
      transaction: deliverTx.hash,
      payer: verified.principal,
      extra: { jobId, responseHash: rhResp, openTx: payment.payload.openTx ?? "", settlement: "delivered" },
    };
    res.setHeader(HEADER_RESPONSE, encodeHeader(settlement));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(raw);
  };

  /** Returns an error string, or the verified job's principal. Trusts only on-chain state, not the payload. */
  const verifyEscrowPayment = async (
    p: PaymentPayload<Record<string, string>>,
    rh: string,
  ): Promise<string | { principal: string }> => {
    if (p.x402Version !== X402_VERSION) return "unsupported x402Version";
    if (p.accepted?.scheme !== ESCROW_SCHEME) return `scheme ${p.accepted?.scheme} not accepted here`;
    const jobId = p.payload?.jobId;
    if (!/^0x[0-9a-fA-F]{64}$/.test(jobId ?? "")) return "invalid jobId";
    const job = await escrow.jobs(jobId);
    const now = BigInt((await opts.provider.getBlock("latest"))!.timestamp);
    if (Number(job.status) !== JobStatus.Open) return "escrow job is not open";
    if (job.payee.toLowerCase() !== opts.payTo.toLowerCase()) return "escrow payee mismatch";
    if (job.token.toLowerCase() !== opts.token.toLowerCase()) return "escrow token mismatch";
    if (job.amount < opts.price) return "escrow amount below price";
    if (job.requestHash !== rh) return "escrow is bound to a different request";
    if (job.deadline < now + MIN_DEADLINE_MARGIN_S) return "escrow deadline too close";
    return { principal: job.principal as string };
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) json(res, err instanceof BadRequestError ? 400 : 500, { error: message });
    });
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://${host}:${addr.port}`;
      resolve({
        url: baseUrl + opts.path,
        descriptorUrl: `${baseUrl}/.well-known/tollgate.json`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BadRequestError("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new BadRequestError("body must be a JSON object"));
      }
    });
    req.on("error", reject);
  });
}

export const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`;
