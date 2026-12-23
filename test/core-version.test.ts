// The shared core is a caret range on the current line, so apps that install
// agent-query-core themselves get the same InteractionBroker a2a-query uses.

import { describe, it, expect } from "vitest";
import { InteractionBroker } from "../src/index.js";

describe("agent-query-core", () => {
  it("the re-exported InteractionBroker reports an elapsed human wait as timedOut (core 0.3)", async () => {
    const broker = new InteractionBroker();
    const unsubscribe = broker.subscribe(() => {});
    const outcome = await broker.gate("input-required", "demo", {}, { timeoutMs: 1 });
    unsubscribe();
    expect(outcome.timedOut).toBe(true);
  });
});
