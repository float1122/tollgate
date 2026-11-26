// Demo tasks shown as buttons on the dashboard.
import type { Task } from "./buyer";

export const DEMO_ARTICLE =
  "Seoul's riverside parks drew record crowds this autumn as the city extended night hours along the 한강. " +
  "Tourism officials said visits to 경복궁 rose sharply after the palace opened evening tours. " +
  "Local cafes near 북촌 한옥마을 reported longer lines on weekends. " +
  "The city plans to add more night tours at 경복궁 and new walking routes by the 한강 next year. " +
  "Officials also reminded visitors to check weather forecasts before visiting.";

export interface Scenario {
  id: string;
  title: string;
  description: string;
  task: Task;
  /** seconds the buyer gives a seller before the escrow can be refunded */
  jobTimeoutSeconds?: number;
  /** make the romanizer fail after payment (shows the refund path) */
  failRomanizer?: boolean;
}

export const SCENARIOS: Scenario[] = [
  {
    id: "brief",
    title: "Korean travel brief",
    description: "Summarize an English article, then romanize the Korean place names. Two paid calls, two settlements.",
    task: { text: DEMO_ARTICLE },
  },
  {
    id: "over-limit",
    title: "Over the spending limit",
    description: "The agent tries a 0.75 tUSD premium seller. The escrow's per-call limit (0.50) rejects the mandate. No funds move.",
    task: { text: DEMO_ARTICLE, preferSeller: { summarize: "summarize-pro" } },
  },
  {
    id: "refund",
    title: "Seller goes down → refund",
    description: "The romanizer verifies the payment but fails before delivering. The buyer signs a Cancel and the escrow refunds in the same transaction; the seller can no longer deliver.",
    task: { text: "경복궁 근처 한강 공원" },
    jobTimeoutSeconds: 20,
    failRomanizer: true,
  },
];
