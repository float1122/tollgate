// "Direct on-chain escrow" path: a relayer (acting as the gateway) submits the agent-signed mandate
// to TollEscrow, and later the agent's acceptance. The buyer agent key never needs gas.
import { Contract, Interface, Signer, isError } from "ethers";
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
    try {
      const tx = await this.escrow.openJob(m, ctx.mandateSignature);
      await tx.wait();
      return {
        txHash: tx.hash,
        payload: { jobId: m.jobId, openTx: tx.hash, mandate: JSON.stringify(mandateToJson(m)), signature: ctx.mandateSignature },
      };
    } catch (err) {
      throw this.asRejection(err);
    }
  }

  async settle(ctx: SettlementContext): Promise<SettlementReceipt> {
    try {
      const tx = await this.escrow.settle(ctx.jobId, ctx.responseHash, ctx.acceptanceSignature);
      await tx.wait();
      return { txHash: tx.hash, status: "settled" };
    } catch (err) {
      throw this.asRejection(err);
    }
  }

  async refund(jobId: string): Promise<SettlementReceipt> {
    try {
      const tx = await this.escrow.refund(jobId);
      await tx.wait();
      return { txHash: tx.hash, status: "settled" };
    } catch (err) {
      throw this.asRejection(err);
    }
  }

  async dispute(jobId: string, disputeSignature: string): Promise<SettlementReceipt> {
    try {
      const tx = await this.escrow.dispute(jobId, disputeSignature);
      await tx.wait();
      return { txHash: tx.hash, status: "disputed" };
    } catch (err) {
      throw this.asRejection(err);
    }
  }

  async cancel(jobId: string, cancelSignature: string): Promise<SettlementReceipt> {
    try {
      const tx = await this.escrow.cancel(jobId, cancelSignature);
      await tx.wait();
      return { txHash: tx.hash, status: "settled" };
    } catch (err) {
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
