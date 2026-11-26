// x402 v2 message shapes and header codecs (PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE).
// Spec reference: https://www.x402.org/ (v2 uses CAIP-2 network ids and base64 JSON headers).

export const X402_VERSION = 2;
export const HEADER_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_RESPONSE = "PAYMENT-RESPONSE";

export interface ResourceInfo {
  url: string;
  description: string;
  mimeType: string;
}

export interface PaymentRequirements {
  scheme: string; // "tollgate-escrow" (on-chain escrow) or "exact" (HSP Gateway, EIP-3009)
  network: string; // CAIP-2, e.g. "eip155:133"
  amount: string; // atomic units
  asset: string; // token address
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, string>;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
}

export interface PaymentPayload<T = Record<string, unknown>> {
  x402Version: number;
  resource: ResourceInfo;
  accepted: PaymentRequirements;
  payload: T;
}

export interface SettlementResponse {
  success: boolean;
  network: string;
  transaction: string; // escrow lock tx (settlement follows after buyer acceptance)
  payer: string;
  extra: Record<string, string>;
}

export function encodeHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

export function decodeHeader<T>(header: string | null | undefined): T {
  if (!header) throw new Error("missing x402 header");
  const parsed: unknown = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  if (typeof parsed !== "object" || parsed === null) throw new Error("x402 header is not an object");
  return parsed as T;
}

export function isPaymentRequired(v: unknown): v is PaymentRequired {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Partial<PaymentRequired>;
  return o.x402Version === X402_VERSION && Array.isArray(o.accepts) && typeof o.resource?.url === "string";
}
