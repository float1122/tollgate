// Payment execution is behind one interface so the buyer agent does not care whether a call is
// paid through the on-chain Tollgate escrow or through the HSP Gateway (HashKey Settlement Platform).
import type { PaymentRequirements } from "../lib/x402";
import type { Mandate } from "../lib/mandate";

export interface PaymentContext {
  requirements: PaymentRequirements;
  mandate: Mandate;
  mandateSignature: string;
}

export interface PaymentProof {
  /** Fields that go into the x402 PAYMENT-SIGNATURE payload for the seller to verify. */
  payload: Record<string, string>;
  /** On-chain tx hash that locked / transferred the funds, if any. */
  txHash?: string;
}

export interface SettlementContext {
  jobId: string;
  responseHash: string;
  acceptanceSignature: string;
}

export interface SettlementReceipt {
  txHash?: string;
  status: "settled" | "finalized" | "pending" | "disputed";
}

export interface PaymentAdapter {
  readonly id: string;
  /** Human-readable reason when the adapter is not usable right now, else null. */
  unavailableReason(): string | null;
  supports(req: PaymentRequirements): boolean;
  pay(ctx: PaymentContext): Promise<PaymentProof>;
  settle(ctx: SettlementContext): Promise<SettlementReceipt>;
  refund(jobId: string): Promise<SettlementReceipt>;
  /** Contest a delivered response (agent-signed, relayer-submitted). */
  dispute(jobId: string, disputeSignature: string): Promise<SettlementReceipt>;
  /** Cancel an undelivered job right away (agent-signed, relayer-submitted). */
  cancel(jobId: string, cancelSignature: string): Promise<SettlementReceipt>;
}

export class PaymentRejectedError extends Error {
  constructor(public readonly reason: string, message: string) {
    super(message);
    this.name = "PaymentRejectedError";
  }
}
