// Audit 1212: the hub records a run's events for replay. Slicing bus.recent() by a start index
// returns nothing once the 500-event history is full, which overwrote recordings with [].
import { test } from "node:test";
import assert from "node:assert/strict";
import { FlowBus } from "../lib/events";

test("record() captures a run's events even after the history buffer is full", () => {
  const bus = new FlowBus();
  for (let i = 0; i < 600; i++) bus.emitFlow({ type: "request", runId: "old", actor: "buyer", message: `old ${i}` });
  const stop = bus.record();
  for (let i = 0; i < 5; i++) bus.emitFlow({ type: "request", runId: "new", actor: "buyer", message: `new ${i}` });
  const events = stop();
  assert.equal(events.length, 5);
  assert.deepEqual(events.map((e) => e.message), ["new 0", "new 1", "new 2", "new 3", "new 4"]);
  bus.emitFlow({ type: "request", runId: "later", actor: "buyer", message: "after stop" });
  assert.equal(events.length, 5);
  assert.equal(bus.listenerCount("flow"), 0);
});
