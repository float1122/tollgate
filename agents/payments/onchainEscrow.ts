// "Direct on-chain escrow" path: a relayer (acting as the gateway) submits the agent-signed mandate
// to TollEscrow, and later the agent's acceptance. The buyer agent key never needs gas.
import { Contract, Interface, NonceManager, Signer, isError } from "ethers";
import { ESCROW_ABI } from "../lib/abi";
import { mandateToJson } from "../lib/mandate";
import type { PaymentRequirements } from "../lib/x402";
import {
  PaymentAdapter,
  PaymentContext,
  PaymentProof,
  PaymentRejectedError,
  SettlementContext,
  SettlementReceipt,
} from "./adapter";

export const ESCROW_SCHEME = "tollgate-escrow";
const escrowInterface = new Interface(ESCROW_ABI);

/** Turn a contract revert into its custom error name (e.g. "PerCallLimitExceeded"). */
export function decodeRevert(err: unknown): string | null {
  const data = findRevertData(err);
  if (!data) return null;
  try {
    return escrowInterface.parseError(data)?.name ?? null;
  } catch {
    return null;
  }
}

function findRevertData(err: unknown, depth = 0): string | null {
  if (!err || typeof err !== "object" || depth > 5) return null;
  const o = err as Record<string, unknown>;
  if (typeof o.data === "string" && o.data.startsWith("0x") && o.data.length >= 10) return o.data;
  for (const key of ["error", "info", "cause"]) {
    const found = findRevertData(o[key], depth + 1);
    if (found) return found;
  }
  return null;
}

export class OnchainEscrowAdapter implements PaymentAdapter {
  readonly id = "onchain-escrow";
  private readonly escrow: Contract;

  constructor(private readonly relayer: Signer, private readonly escrowAddress: string, private readonly network: string) {
    this.escrow = new Contract(escrowAddress, ESCROW_ABI, relayer);
  }

  unavailableReason(): string | null {
    return null;
  }

  supports(req: PaymentRequirements): boolean {
    return (
      req.scheme === ESCROW_SCHEME &&
      req.network === this.network &&
      req.extra.escrow?.toLowerCase() === this.escrowAddress.toLowerCase()
    );
  }

  async pay(ctx: PaymentContext): Promise<PaymentProof> {
    const m = ctx.mandate;
    const txHash = await this.send("openJob", [m, ctx.mandateSignature]);
    return {
      txHash,
      payload: { jobId: m.jobId, openTx: txHash, mandate: JSON.stringify(mandateToJson(m)), signature: ctx.mandateSignature },
    };
  }

  async settle(ctx: SettlementContext): Promise<SettlementReceipt> {
    return { txHash: await this.send("settle", [ctx.jobId, ctx.responseHash, ctx.acceptanceSignature]), status: "settled" };
  }

  async refund(jobId: string): Promise<SettlementReceipt> {
    return { txHash: await this.send("refund", [jobId]), status: "settled" };
  }

  async dispute(jobId: string, disputeSignature: string): Promise<SettlementReceipt> {
    return { txHash: await this.send("dispute", [jobId, disputeSignature]), status: "disputed" };
  }

  async cancel(jobId: string, cancelSignature: string): Promise<SettlementReceipt> {
    return { txHash: await this.send("cancel", [jobId, cancelSignature]), status: "settled" };
  }

  /**
   * Simulate first so a revert surfaces as a named error without sending anything, then send.
   * ethers' NonceManager bumps its counter before broadcasting; a failed send would leave a nonce
   * gap that blocks every later transaction, so the counter is reset on failure.
   */
  private async send(method: string, args: unknown[]): Promise<string> {
    const fn = this.escrow.getFunction(method);
    try {
      await fn.staticCall(...args);
    } catch (err) {
      throw this.asRejection(err);
    }
    try {
      const tx = await fn(...args);
      await tx.wait();
      return tx.hash as string;
    } catch (err) {
      if (this.relayer instanceof NonceManager) this.relayer.reset();
      throw this.asRejection(err);
    }
  }

  private asRejection(err: unknown): Error {
    const name = decodeRevert(err);
    if (name) return new PaymentRejectedError(name, `TollEscrow rejected the call: ${name}`);
    if (isError(err, "CALL_EXCEPTION")) return new PaymentRejectedError("CALL_EXCEPTION", err.shortMessage);
    return err instanceof Error ? err : new Error(String(err));
  }
}
