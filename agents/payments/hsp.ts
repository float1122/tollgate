// HSP (HashKey Settlement Platform) Agentic Payment path — PLACEHOLDER, NOT CALLED YET.
//
// The HSP QA MCP endpoint (https://mcp-qa.hashkeymerchant.com/, Streamable HTTP, server key
// "hsp-agentic-payment") only answers allow-listed egress IPs. Until the allow-list is granted this
// adapter reports itself unavailable and never opens a network connection.
//
// Tool sequence from the hackathon Agentic Payment Guide (rev. 2026-10-30):
//   get_chain_config -> create_order -> prepare_payment -> (wallet EIP-712 sign) ->
//   finalize_payment -> submit_payment -> query_payment (poll every 15 s until payment-finalized)
import type { PaymentRequirements } from "../lib/x402";
import {
  PaymentAdapter,
  PaymentContext,
  PaymentProof,
  SettlementContext,
  SettlementReceipt,
} from "./adapter";

export const HSP_MCP_URL = "https://mcp-qa.hashkeymerchant.com/";
export const HSP_TOOLS = [
  "get_chain_config",
  "create_order",
  "get_order",
  "prepare_payment",
  "finalize_payment",
  "estimate_fee",
  "submit_payment",
  "query_payment",
] as const;
export type HspTool = (typeof HSP_TOOLS)[number];

/** Transport used to call an MCP tool. Inject a real MCP client once the allow-list is granted. */
export interface McpToolCaller {
  call(tool: HspTool, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface HspConfig {
  enabled: boolean;
  /** Team label; must be identical on create and query for attribution (attribution_verified). */
  merchantName: string;
  caller?: McpToolCaller;
}

/** Build create_order arguments: an x402 v2 cart mandate from the seller's payment terms. */
export function buildCreateOrderArgs(cfg: HspConfig, req: PaymentRequirements, orderRef: string, description: string) {
  const usd = (Number(req.amount) / 1e6).toFixed(2);
  return {
    merchant_name: cfg.merchantName,
    pay_to: req.payTo,
    cart_mandate: {
      id: orderRef,
      supported_methods: "https://www.x402.org/",
      data: { x402Version: 2, network: req.network, asset: req.asset, amount: req.amount },
      details: {
        display_items: [{ label: description, amount: { currency: "USD", value: usd } }],
        total: { label: "Total", amount: { currency: "USD", value: usd } },
      },
    },
  };
}

/** prepare_payment: pick EIP-3009 for USDC, Permit2 for USDT (per HSP onboarding table). */
export function buildPreparePaymentArgs(orderId: string, payer: string, tokenSymbol: "USDC" | "USDT") {
  return { order_id: orderId, payer, method: tokenSymbol === "USDC" ? "eip3009" : "permit2" };
}

export class HspNotEnabledError extends Error {
  constructor() {
    super("HSP path is disabled: QA MCP allow-list not granted yet");
    this.name = "HspNotEnabledError";
  }
}

export class HspAdapter implements PaymentAdapter {
  readonly id = "hsp-gateway";

  constructor(private readonly cfg: HspConfig) {}

  unavailableReason(): string | null {
    if (!this.cfg.enabled) return "HSP QA MCP allow-list pending (egress IP not registered)";
    if (!this.cfg.caller) return "no MCP client configured";
    return null;
  }

  supports(req: PaymentRequirements): boolean {
    return req.scheme === "exact" && req.extra.via === "hsp";
  }

  async pay(ctx: PaymentContext): Promise<PaymentProof> {
    const caller = this.requireCaller();
    const order = await caller.call(
      "create_order",
      buildCreateOrderArgs(this.cfg, ctx.requirements, ctx.mandate.jobId, ctx.requirements.extra.description ?? "API call"),
    );
    const orderId = String(order.order_id);
    const quote = await caller.call(
      "prepare_payment",
      buildPreparePaymentArgs(orderId, ctx.mandate.principal, ctx.requirements.extra.symbol === "USDT" ? "USDT" : "USDC"),
    );
    // TODO(hsp): sign quote.typed_data (TransferWithAuthorization / PermitTransferFrom) with the payer wallet,
    // re-sign if the 5-minute quote expired, then finalize_payment + submit_payment(gas_fee_advanced).
    void quote;
    throw new Error("HSP signing step not implemented until the allow-list is granted");
  }

  async settle(_ctx: SettlementContext): Promise<SettlementReceipt> {
    // HSP settles on submit_payment; poll query_payment until "payment-finalized".
    this.requireCaller();
    return { status: "pending" };
  }

  async refund(_jobId: string): Promise<SettlementReceipt> {
    throw new Error("HSP payments are final on-chain transfers; refunds go through the merchant flow");
  }

  async dispute(_jobId: string, _sig: string): Promise<SettlementReceipt> {
    throw new Error("HSP payments have no on-chain dispute; use the merchant refund flow");
  }

  async cancel(_jobId: string, _sig: string): Promise<SettlementReceipt> {
    throw new Error("HSP payments are final on-chain transfers; refunds go through the merchant flow");
  }

  private requireCaller(): McpToolCaller {
    if (!this.cfg.enabled || !this.cfg.caller) throw new HspNotEnabledError();
    return this.cfg.caller;
  }
}
