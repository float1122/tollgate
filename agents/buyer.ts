// Buyer agent: takes a task, plans which paid services it needs (rule-based, no LLM key),
// discovers sellers, answers their x402 402 terms with a signed Payment Mandate, pays through a
// PaymentAdapter, checks the response, signs an Acceptance and settles (or refunds on failure).
import { Contract, Provider, Signer, TypedDataEncoder, hexlify, keccak256, randomBytes, toUtf8Bytes } from "ethers";
import { ESCROW_ABI, JobStatus } from "./lib/abi";
import {
  Mandate,
  mandateToJson,
  requestHash,
  responseHash,
  signAcceptance,
  signCancel,
  signDispute,
  signMandate,
  tollgateDomain,
  MANDATE_TYPES,
} from "./lib/mandate";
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
  isPaymentRequired,
} from "./lib/x402";
import { PaymentAdapter, PaymentRejectedError } from "./payments/adapter";
import { containsHangul } from "./services/romanize";
import { splitSentences } from "./services/summarize";
import type { Emit, FlowEventType } from "./lib/events";

const MANDATE_VALIDITY_S = 120n;
const REFUND_POLL_MS = 3000;

export interface ServiceDescriptor {
  id: string;
  name: string;
  capability: string;
  resource: string;
  payTo: string;
  price: { amount: string; label: string; symbol: string };
}

export interface Task {
  text: string;
  /** Force a specific seller id for a capability (used by demo scenarios). */
  preferSeller?: Record<string, string>;
}

export interface StepResult {
  capability: string;
  seller: string;
  status: "settled" | "refunded" | "disputed" | "rejected" | "failed";
  amount?: string;
  jobId?: string;
  openTx?: string;
  settleTx?: string;
  refundTx?: string;
  disputeTx?: string;
  reason?: string;
  output?: Record<string, unknown>;
}

export interface RunResult {
  runId: string;
  steps: StepResult[];
  output: string | null;
}

export interface BuyerOptions {
  agent: Signer; // signs mandates and acceptances; never sends transactions
  principal: string; // whose funds the policy lets the agent spend
  escrow: string;
  chainId: bigint;
  provider: Provider;
  adapters: PaymentAdapter[];
  directory: string[]; // seller descriptor URLs
  /** seller id -> payee address the buyer trusts; a 402 asking to pay anyone else is refused */
  trustedPayees: Record<string, string>;
  /** token addresses the buyer is willing to pay in */
  acceptedAssets: string[];
  taskBudget: bigint; // soft, off-chain cap per task; per-call/daily caps are enforced on-chain
  jobTimeoutSeconds: number;
  emit: Emit;
  sleep?: (ms: number) => Promise<void>;
  /** default true: cancel an undelivered job at once when the seller fails; false = watchdog only */
  cancelOnFailure?: boolean;
}

interface PlannedStep {
  capability: string;
  input: (prev: Record<string, unknown> | undefined) => Record<string, unknown>;
}

/** Rule-based planner: summarize long text, romanize any Korean in what we keep. */
export function plan(text: string): PlannedStep[] {
  const steps: PlannedStep[] = [];
  if (splitSentences(text).length >= 3) {
    steps.push({ capability: "summarize", input: () => ({ text, maxSentences: 2 }) });
  }
  if (containsHangul(text)) {
    steps.push({
      capability: "romanize",
      input: (prev) => ({ text: typeof prev?.summary === "string" ? prev.summary : text, capitalize: true }),
    });
  }
  return steps;
}

export class BuyerAgent {
  private readonly sleep: (ms: number) => Promise<void>;
  private agentAddress = "";
  private spentThisTask = 0n;

  constructor(private readonly o: BuyerOptions) {
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async run(task: Task, runId = hexlify(randomBytes(4))): Promise<RunResult> {
    this.agentAddress = await this.o.agent.getAddress();
    this.spentThisTask = 0n;
    const say = (type: FlowEventType, message: string, extra: { txHash?: string; data?: Record<string, unknown> } = {}) =>
      this.o.emit({ type, runId, actor: "buyer", message, ...extra });

    say("task", `New task (${task.text.length} chars)`, { data: { text: task.text.slice(0, 280) } });
    const steps = plan(task.text);
    say("plan", steps.length ? `Plan: ${steps.map((s) => s.capability).join(" → ")}` : "Nothing to buy for this task", {
      data: { steps: steps.map((s) => s.capability) },
    });

    const catalog = await this.discover(runId);
    const results: StepResult[] = [];
    let prev: Record<string, unknown> | undefined;
    for (const step of steps) {
      const result = await this.callPaid(runId, catalog, step.capability, step.input(prev), task.preferSeller?.[step.capability]);
      results.push(result);
      if (result.status !== "settled") break;
      prev = result.output;
    }

    const last = results[results.length - 1];
    const output =
      last?.status === "settled"
        ? String(last.output?.romanized ?? last.output?.summary ?? "")
        : null;
    say("done", output ? "Task complete" : "Task ended without a paid result", { data: { output, steps: results } });
    return { runId, steps: results, output };
  }

  private async discover(runId: string): Promise<ServiceDescriptor[]> {
    const found: ServiceDescriptor[] = [];
    for (const url of this.o.directory) {
      try {
        const res = await fetch(url);
        if (res.ok) found.push((await res.json()) as ServiceDescriptor);
      } catch {
        // an offline seller is just not listed
      }
    }
    this.o.emit({
      type: "discover",
      runId,
      actor: "buyer",
      message: `Found ${found.length} sellers: ${found.map((d) => `${d.capability}@${d.price.label}`).join(", ")}`,
      data: { sellers: found.map((d) => ({ id: d.id, capability: d.capability, price: d.price.label })) },
    });
    return found;
  }

  private async callPaid(
    runId: string,
    catalog: ServiceDescriptor[],
    capability: string,
    body: Record<string, unknown>,
    preferSeller?: string,
  ): Promise<StepResult> {
    const say = (type: FlowEventType, message: string, extra: { txHash?: string; data?: Record<string, unknown> } = {}) =>
      this.o.emit({ type, runId, actor: "buyer", message, ...extra });

    const candidates = catalog
      .filter((d) => d.capability === capability && (!preferSeller || d.id === preferSeller))
      .sort((a, b) => (BigInt(a.price.amount) < BigInt(b.price.amount) ? -1 : 1));
    const seller = candidates[0];
    if (!seller) {
      say("error", `No seller offers ${capability}`);
      return { capability, seller: "-", status: "failed", reason: "no seller" };
    }

    // 1. unpaid call -> 402 with terms
    say("request", `POST ${new URL(seller.resource).pathname} to ${seller.name}`);
    const first = await this.post(seller.resource, body, runId);
    if (first.status !== 402) {
      say("error", `Expected 402, got ${first.status}`);
      return { capability, seller: seller.id, status: "failed", reason: `HTTP ${first.status}` };
    }
    const terms = this.readTerms(first.headers.get(HEADER_REQUIRED), first.text);

    // 2. pick a payment path the seller accepts and we can execute right now
    let chosen: { req: PaymentRequirements; adapter: PaymentAdapter } | undefined;
    for (const req of terms.accepts) {
      for (const adapter of this.o.adapters.filter((a) => a.supports(req))) {
        const why = adapter.unavailableReason();
        if (why) {
          say("adapter-skipped", `${adapter.id} for ${req.scheme}: ${why}`, { data: { scheme: req.scheme } });
        } else if (!chosen) {
          chosen = { req, adapter };
        }
      }
    }
    if (!chosen) return { capability, seller: seller.id, status: "failed", reason: "no usable payment path" };
    const { req, adapter } = chosen;

    // 3. sanity checks before signing anything: the 402 terms must match the advertised offer
    const termsProblem = this.checkTerms(seller, req);
    if (termsProblem) {
      say("terms-rejected", `402 terms refused: ${termsProblem}`, { data: { reason: termsProblem } });
      return { capability, seller: seller.id, status: "rejected", reason: termsProblem };
    }
    const rh = requestHash(terms.resource.url, body);
    if (req.extra.requestHash && req.extra.requestHash !== rh) {
      say("error", "Seller quoted a different request hash; refusing to pay");
      return { capability, seller: seller.id, status: "failed", reason: "request hash mismatch" };
    }
    const amount = BigInt(req.amount);
    if (this.spentThisTask + amount > this.o.taskBudget) {
      say("payment-rejected", "Task budget would be exceeded; not signing", { data: { reason: "TaskBudget" } });
      return { capability, seller: seller.id, status: "rejected", reason: "TaskBudget" };
    }

    // 4. Payment Mandate from the seller's terms, signed by the agent key
    const now = BigInt((await this.o.provider.getBlock("latest"))!.timestamp);
    const timeout = BigInt(Math.min(req.maxTimeoutSeconds, this.o.jobTimeoutSeconds));
    const mandate: Mandate = {
      jobId: keccak256(toUtf8Bytes(`${runId}:${capability}:${hexlify(randomBytes(16))}`)),
      principal: this.o.principal,
      agent: this.agentAddress,
      payee: req.payTo,
      token: req.asset,
      amount,
      requestHash: rh,
      deadline: now + timeout,
      validUntil: now + MANDATE_VALIDITY_S,
    };
    const domain = tollgateDomain(this.o.chainId, this.o.escrow);
    const mandateSignature = await signMandate(this.o.agent, domain, mandate);
    say("mandate-signed", `Payment Mandate signed: ${formatUnits6(amount)} ${req.extra.symbol ?? ""} to ${short(req.payTo)}`, {
      data: { mandate: mandateToJson(mandate), digest: TypedDataEncoder.hash(domain, MANDATE_TYPES, mandate) },
    });

    // 5. execute payment (gateway/relayer submits the mandate)
    let proof;
    try {
      proof = await adapter.pay({ requirements: req, mandate, mandateSignature });
    } catch (err) {
      const reason = err instanceof PaymentRejectedError ? err.reason : (err as Error).message;
      say("payment-rejected", `Payment rejected: ${reason}`, {
        data: { reason, seller: seller.name, amount: formatUnits6(amount), symbol: req.extra.symbol ?? "" },
      });
      return { capability, seller: seller.id, status: "rejected", reason, amount: req.amount };
    }
    this.spentThisTask += amount;
    say("escrow-opened", `Escrow locked ${formatUnits6(amount)} ${req.extra.symbol ?? ""} (job ${short(mandate.jobId)})`, {
      txHash: proof.txHash,
      data: { jobId: mandate.jobId, adapter: adapter.id, seller: seller.name, amount: formatUnits6(amount), symbol: req.extra.symbol ?? "" },
    });
    const base: StepResult = { capability, seller: seller.id, status: "failed", amount: req.amount, jobId: mandate.jobId, openTx: proof.txHash };

    // Funds are locked from here on: any failure (network error, missing/malformed PAYMENT-RESPONSE,
    // a settle revert such as ResponseMismatch) must go through recover(), never escape run() and leave a
    // Delivered job for the seller to claim once the dispute window closes.
    let settled: StepResult | null;
    try {
      settled = await this.receiveAndSettle(say, seller, capability, body, runId, terms, req, proof, mandate.jobId, domain, amount, base, adapter);
    } catch (err) {
      say("service-failed", `Paid call failed after payment (${(err as Error).message}); recovering`);
      if ((await this.jobStatus(mandate.jobId)) === JobStatus.Settled) return { ...base, status: "settled" };
      settled = null;
    }
    return settled ?? this.recover(runId, adapter, base, mandate.deadline);
  }

  /** Steps 6-7: paid retry, check the response, accept exactly those bytes. Returns null when not acceptable. */
  private async receiveAndSettle(
    say: (type: FlowEventType, message: string, extra?: { txHash?: string; data?: Record<string, unknown> }) => void,
    seller: ServiceDescriptor,
    capability: string,
    body: Record<string, unknown>,
    runId: string,
    terms: PaymentRequired,
    req: PaymentRequirements,
    proof: Awaited<ReturnType<PaymentAdapter["pay"]>>,
    jobId: string,
    domain: ReturnType<typeof tollgateDomain>,
    amount: bigint,
    base: StepResult,
    adapter: PaymentAdapter,
  ): Promise<StepResult | null> {
    // 6. paid retry
    const payload: PaymentPayload = { x402Version: X402_VERSION, resource: terms.resource, accepted: req, payload: proof.payload };
    const paid = await this.post(seller.resource, body, runId, encodeHeader(payload));
    if (paid.status !== 200) {
      say("service-failed", `Seller answered HTTP ${paid.status}`);
      return null;
    }

    // 7. check what we got, then accept exactly those bytes
    const rhResp = responseHash(paid.text);
    const sellerSays = decodeHeader<SettlementResponse>(paid.headers.get(HEADER_RESPONSE));
    let output: Record<string, unknown> = {};
    try {
      output = JSON.parse(paid.text) as Record<string, unknown>;
    } catch {
      output = {};
    }
    if (sellerSays?.extra?.responseHash !== rhResp || !acceptable(capability, output)) {
      say("service-failed", "Response failed the buyer's checks; not accepting");
      return null;
    }
    say("service-response", `${seller.name} answered`, { data: { output, responseHash: rhResp } });

    const acceptanceSignature = await signAcceptance(this.o.agent, domain, jobId, rhResp);
    say("acceptance-signed", `Acceptance signed over response hash ${short(rhResp)}`);
    const receipt = await adapter.settle({ jobId, responseHash: rhResp, acceptanceSignature });
    say("settled", `Settled ${formatUnits6(amount)} ${req.extra.symbol ?? ""} to ${seller.name}`, {
      txHash: receipt.txHash,
      data: { jobId },
    });
    return { ...base, status: "settled", settleTx: receipt.txHash, output };
  }

  /** Seller check: price <= advertised, asset accepted, payee on the trust list. */
  private checkTerms(seller: ServiceDescriptor, req: PaymentRequirements): string | null {
    const trusted = this.o.trustedPayees[seller.id];
    if (!trusted || trusted.toLowerCase() !== req.payTo.toLowerCase()) return "UntrustedPayee";
    if (!this.o.acceptedAssets.some((a) => a.toLowerCase() === req.asset.toLowerCase())) return "UnexpectedAsset";
    if (BigInt(req.amount) > BigInt(seller.price.amount)) return "PriceAboveAdvertised";
    return null;
  }

  /**
   * No usable answer. Never leaves the seller a window to slip in a delivery unnoticed:
   *  - job Delivered            -> dispute right away (inside the dispute window)
   *  - job Open                 -> signed cancel: instant refund, later deliveries are blocked
   *  - cancel unavailable/fails -> watchdog: poll until the deadline, switch to dispute if a
   *                                delivery shows up, and also if refund reverts with AlreadyDelivered
   */
  private async recover(runId: string, adapter: PaymentAdapter, base: StepResult, deadline: bigint): Promise<StepResult> {
    const jobId = base.jobId!;
    if ((await this.jobStatus(jobId)) === JobStatus.Delivered) return this.dispute(runId, adapter, base);
    if (this.o.cancelOnFailure !== false) {
      try {
        const sig = await signCancel(this.o.agent, tollgateDomain(this.o.chainId, this.o.escrow), jobId);
        const receipt = await adapter.cancel(jobId, sig);
        return this.refunded(runId, base, receipt.txHash, "Cancelled the undelivered job: refund in the same tx");
      } catch (err) {
        if (err instanceof PaymentRejectedError && err.reason === "AlreadyDelivered") return this.dispute(runId, adapter, base);
        this.o.emit({ type: "refund-wait", runId, actor: "buyer", message: `Cancel failed (${(err as Error).message}); watching until the deadline` });
      }
    }
    return this.watchUntilDeadline(runId, adapter, base, deadline);
  }

  private async watchUntilDeadline(runId: string, adapter: PaymentAdapter, base: StepResult, deadline: bigint): Promise<StepResult> {
    const jobId = base.jobId!;
    this.o.emit({ type: "refund-wait", runId, actor: "buyer", message: `Watching the job; refund unlocks after the deadline (${deadline})` });
    for (;;) {
      if ((await this.jobStatus(jobId)) === JobStatus.Delivered) return this.dispute(runId, adapter, base);
      const now = BigInt((await this.o.provider.getBlock("latest"))!.timestamp);
      if (now > deadline) break;
      await this.sleep(REFUND_POLL_MS);
    }
    try {
      const receipt = await adapter.refund(jobId);
      return this.refunded(runId, base, receipt.txHash, `Refunded ${formatUnits6(BigInt(base.amount ?? 0))} to the principal`);
    } catch (err) {
      if (err instanceof PaymentRejectedError && err.reason === "AlreadyDelivered") return this.dispute(runId, adapter, base);
      throw err;
    }
  }

  private async dispute(runId: string, adapter: PaymentAdapter, base: StepResult): Promise<StepResult> {
    const sig = await signDispute(this.o.agent, tollgateDomain(this.o.chainId, this.o.escrow), base.jobId!);
    const receipt = await adapter.dispute(base.jobId!, sig);
    this.o.emit({
      type: "disputed",
      runId,
      actor: "buyer",
      message: "Delivered response rejected: dispute filed inside the window, funds frozen for the arbiter",
      txHash: receipt.txHash,
      data: { jobId: base.jobId },
    });
    return { ...base, status: "disputed", disputeTx: receipt.txHash };
  }

  private refunded(runId: string, base: StepResult, txHash: string | undefined, message: string): StepResult {
    this.spentThisTask -= BigInt(base.amount ?? 0);
    this.o.emit({ type: "refunded", runId, actor: "buyer", message, txHash, data: { jobId: base.jobId } });
    return { ...base, status: "refunded", refundTx: txHash };
  }

  private async jobStatus(jobId: string): Promise<number> {
    const escrow = new Contract(this.o.escrow, ESCROW_ABI, this.o.provider);
    return Number((await escrow.jobs(jobId)).status);
  }

  private readTerms(header: string | null, bodyText: string): PaymentRequired {
    const fromHeader = header ? decodeHeader<PaymentRequired>(header) : JSON.parse(bodyText);
    if (!isPaymentRequired(fromHeader)) throw new Error("malformed 402 response");
    return fromHeader;
  }

  private async post(url: string, body: unknown, runId: string, paymentHeader?: string) {
    const headers: Record<string, string> = { "content-type": "application/json", "x-tollgate-run": runId };
    if (paymentHeader) headers[HEADER_SIGNATURE] = paymentHeader;
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  }
}

/** Minimal acceptance checks: the buyer only pays for a response that is actually usable. */
function acceptable(capability: string, out: Record<string, unknown>): boolean {
  if (capability === "summarize") return typeof out.summary === "string" && out.summary.length > 0;
  if (capability === "romanize") return typeof out.romanized === "string" && out.romanized.length > 0;
  return true;
}

export const formatUnits6 = (v: bigint) => {
  const s = v.toString().padStart(7, "0");
  return `${s.slice(0, -6)}.${s.slice(-6).replace(/0+$/, "").padEnd(2, "0")}`;
};
const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;
