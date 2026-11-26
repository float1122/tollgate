// EIP-712 Payment Mandate and Acceptance, matching contracts/TollEscrow.sol.
import { keccak256, toUtf8Bytes, TypedDataDomain, Signer, verifyTypedData } from "ethers";

export interface Mandate {
  jobId: string;
  principal: string;
  agent: string;
  payee: string;
  token: string;
  amount: bigint;
  requestHash: string;
  deadline: bigint;
  validUntil: bigint;
}

export type MandateJson = { [K in keyof Mandate]: string };

export const MANDATE_TYPES = {
  Mandate: [
    { name: "jobId", type: "bytes32" },
    { name: "principal", type: "address" },
    { name: "agent", type: "address" },
    { name: "payee", type: "address" },
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "requestHash", type: "bytes32" },
    { name: "deadline", type: "uint64" },
    { name: "validUntil", type: "uint64" },
  ],
};

export const ACCEPTANCE_TYPES = {
  Acceptance: [
    { name: "jobId", type: "bytes32" },
    { name: "responseHash", type: "bytes32" },
  ],
};

export const DISPUTE_TYPES = { Dispute: [{ name: "jobId", type: "bytes32" }] };

export function signDispute(signer: Signer, domain: TypedDataDomain, jobId: string) {
  return signer.signTypedData(domain, DISPUTE_TYPES, { jobId });
}

export const CANCEL_TYPES = { Cancel: [{ name: "jobId", type: "bytes32" }] };

export function signCancel(signer: Signer, domain: TypedDataDomain, jobId: string) {
  return signer.signTypedData(domain, CANCEL_TYPES, { jobId });
}

export function tollgateDomain(chainId: bigint, escrow: string): TypedDataDomain {
  return { name: "Tollgate", version: "1", chainId, verifyingContract: escrow };
}

export function signMandate(signer: Signer, domain: TypedDataDomain, m: Mandate): Promise<string> {
  return signer.signTypedData(domain, MANDATE_TYPES, m);
}

export function signAcceptance(signer: Signer, domain: TypedDataDomain, jobId: string, responseHash: string) {
  return signer.signTypedData(domain, ACCEPTANCE_TYPES, { jobId, responseHash });
}

export function recoverMandateSigner(domain: TypedDataDomain, m: Mandate, sig: string): string {
  return verifyTypedData(domain, MANDATE_TYPES, m, sig);
}

export function mandateToJson(m: Mandate): MandateJson {
  return {
    jobId: m.jobId,
    principal: m.principal,
    agent: m.agent,
    payee: m.payee,
    token: m.token,
    amount: m.amount.toString(),
    requestHash: m.requestHash,
    deadline: m.deadline.toString(),
    validUntil: m.validUntil.toString(),
  };
}

export function mandateFromJson(j: MandateJson): Mandate {
  return { ...j, amount: BigInt(j.amount), deadline: BigInt(j.deadline), validUntil: BigInt(j.validUntil) };
}

/** Stable JSON (sorted keys) so both sides hash the same bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Binds a mandate to one exact request: resource URL + body. */
export function requestHash(resourceUrl: string, body: unknown): string {
  return keccak256(toUtf8Bytes(canonicalJson({ resource: resourceUrl, body })));
}

/** Binds an acceptance to the exact response bytes the buyer received. */
export function responseHash(rawBody: string): string {
  return keccak256(toUtf8Bytes(rawBody));
}
