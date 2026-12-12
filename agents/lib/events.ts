// Event bus shared by agents; the hub streams these to the dashboard over SSE.
import { EventEmitter } from "events";

export type FlowEventType =
  | "task"
  | "plan"
  | "discover"
  | "request"
  | "payment-required"
  | "adapter-skipped"
  | "mandate-signed"
  | "escrow-opened"
  | "payment-rejected"
  | "service-verified"
  | "delivered"
  | "terms-rejected"
  | "disputed"
  | "cancelled"
  | "service-response"
  | "service-failed"
  | "acceptance-signed"
  | "settled"
  | "refund-wait"
  | "refunded"
  | "done"
  | "error";

export interface FlowEvent {
  type: FlowEventType;
  runId: string;
  actor: string; // "buyer", "seller:summarize", "chain", ...
  message: string;
  at: number;
  txHash?: string;
  data?: Record<string, unknown>;
}

export type Emit = (e: Omit<FlowEvent, "at">) => void;

export class FlowBus extends EventEmitter {
  private readonly history: FlowEvent[] = [];

  emitFlow: Emit = (e) => {
    const full: FlowEvent = { ...e, at: Date.now() };
    this.history.push(full);
    if (this.history.length > 500) this.history.shift();
    this.emit("flow", full);
  };

  recent(): FlowEvent[] {
    return [...this.history];
  }

  /** Collect every event from now until the returned stop() is called (independent of the history cap). */
  record(): () => FlowEvent[] {
    const events: FlowEvent[] = [];
    const listener = (e: FlowEvent) => events.push(e);
    this.on("flow", listener);
    return () => {
      this.off("flow", listener);
      return events;
    };
  }
}
