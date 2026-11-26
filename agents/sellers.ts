// The two seller agents of the demo: real deterministic text services.
import type { Signer } from "ethers";
import { BadRequestError, SellerOptions } from "./seller";
import { summarize } from "./services/summarize";
import { romanize } from "./services/romanize";

const MAX_TEXT = 8000;

function textField(body: Record<string, unknown>): string {
  const text = body.text;
  if (typeof text !== "string" || text.trim().length === 0) throw new BadRequestError("`text` (string) is required");
  if (text.length > MAX_TEXT) throw new BadRequestError(`text longer than ${MAX_TEXT} chars`);
  return text;
}

type Common = Omit<SellerOptions, "id" | "name" | "description" | "path" | "capability" | "price" | "priceLabel" | "payTo" | "deliverer" | "handler">;

export function summarizerOptions(
  common: Common,
  payTo: string,
  deliverer: Signer,
  price: bigint,
  priceLabel: string,
): SellerOptions {
  return {
    ...common,
    deliverer,
    id: "summarize",
    name: "Brief — extractive summarizer",
    description: "Summarizes English text into its key sentences and keywords",
    path: "/v1/summarize",
    capability: "summarize",
    price,
    priceLabel,
    payTo,
    handler: (body) => {
      const max = typeof body.maxSentences === "number" ? Math.min(5, Math.max(1, Math.floor(body.maxSentences))) : undefined;
      return { ...summarize(textField(body), { maxSentences: max }) };
    },
  };
}

export function romanizerOptions(
  common: Common,
  payTo: string,
  deliverer: Signer,
  price: bigint,
  priceLabel: string,
): SellerOptions {
  return {
    ...common,
    deliverer,
    id: "romanize",
    name: "Hangul — Korean romanizer",
    description: "Romanizes Korean (Hangul) with the Revised Romanization rules",
    path: "/v1/romanize",
    capability: "romanize",
    price,
    priceLabel,
    payTo,
    handler: (body) => ({ ...romanize(textField(body), { capitalize: body.capitalize === true }) }),
  };
}
