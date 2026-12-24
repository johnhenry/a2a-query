// cache.onExternalInvalidate: a listener attached to an already-built client
// hears declared invalidations and folded pushes, even for entries nobody reads.

import { describe, it, expect, vi } from "vitest";
import { TaskState, type Artifact, type StreamResponse, type Task } from "@a2a-js/sdk";
import {
  A2ACache,
  A2AQuery,
  QueryCache,
  agentTag,
  artifactTag,
  createWebhookHandler,
  taskTag,
  type ExternalInvalidateEvent,
  type TaskHandle,
} from "../src/index.js";
import { echoExecutor } from "../src/testing/mockAgent.js";
import { msg, setup } from "./helpers.js";

const artifact = (artifactId: string, text = "x"): Artifact =>
  ({ artifactId, name: "", description: "", parts: [{ content: { $case: "text", value: text } }], extensions: [] }) as never;
const task = (artifacts: Artifact[] = []): Task =>
  ({ id: "t1", contextId: "c", status: { state: TaskState.TASK_STATE_WORKING }, artifacts, history: [] }) as never;
const push = ($case: string, value: unknown): StreamResponse => ({ payload: { $case, value } }) as never;

function listening() {
  const { q, mock } = setup(echoExecutor());
  const events: ExternalInvalidateEvent[] = [];
  const off = q.cache.onExternalInvalidate((e) => events.push(e));
  return { q, mock, events, off };
}

describe("A2ACache.onExternalInvalidate", () => {
  it("is on every client's cache, which is still a core QueryCache", () => {
    const { q } = listening();
    expect(q.cache).toBeInstanceOf(A2ACache);
    expect(q.cache).toBeInstanceOf(QueryCache);
  });

  it("fires for declared tag and key invalidations with no matching entry, until unsubscribed", () => {
    const { q, events, off } = listening();
    const second = vi.fn();
    q.cache.onExternalInvalidate(second);
    q.cache.invalidateTags([agentTag("a1")]);
    const key = { kind: "task", agent: "a1", taskId: "t1" } as const;
    q.cache.invalidateKeys([key]);
    expect(events).toEqual([{ tags: ["agent:a1"] }, { keys: [key] }]);
    off();
    q.cache.invalidateTags([agentTag("a1")]);
    expect(events).toHaveLength(2);
    expect(second).toHaveBeenCalledTimes(3);
  });
});

describe("ingestPush notifies onExternalInvalidate", () => {
  it("sends the touched task and artifact tags for each payload kind", () => {
    const { q, events } = listening();
    q.ingestPush("a1", push("task", task([artifact("a"), artifact("b")])));
    q.ingestPush("a1", push("statusUpdate", { taskId: "t1", status: { state: TaskState.TASK_STATE_WORKING } }));
    q.ingestPush("a1", push("artifactUpdate", { taskId: "t1", artifact: artifact("c"), append: false }));
    expect(events).toEqual([
      { tags: [taskTag("a1", "t1"), artifactTag("a1", "t1", "a"), artifactTag("a1", "t1", "b")] },
      { tags: [taskTag("a1", "t1")] },
      { tags: [taskTag("a1", "t1"), artifactTag("a1", "t1", "c")] },
    ]);
  });

  it("notifies after the write and leaves the entries fresh", () => {
    const { q } = listening();
    let seen: Task | undefined;
    q.cache.onExternalInvalidate(() => (seen = q.taskSnapshot("a1", "t1")?.data as Task));
    q.ingestPush("a1", push("task", task([artifact("a")])));
    expect(seen?.id).toBe("t1");
    expect(q.taskSnapshot("a1", "t1")?.isStale).toBe(false);
    expect(q.artifactSnapshot("a1", "t1", "a")?.isStale).toBe(false);
  });

  it("stays quiet for pushes that carry no task state, and for poll-driven writes", async () => {
    const { q, events } = listening();
    q.ingestPush("a1", push("message", msg("hi")));
    q.ingestPush("a1", push("statusUpdate", { taskId: "" }));
    q.ingestPush("a1", push("artifactUpdate", { taskId: "t1" }));
    await ((await q.sendMessage("a1", msg("hi"))) as TaskHandle).result();
    expect(events).toEqual([]);
  });

  it("fires once per delivery through the webhook handler", async () => {
    const { q, events } = listening();
    const handle = (await q.sendMessage("a1", msg("hi"))) as TaskHandle;
    const handler = createWebhookHandler(q as A2AQuery, { agent: "a1" });
    const body = JSON.stringify({ statusUpdate: { taskId: handle.taskId, status: { state: "TASK_STATE_WORKING" } } });
    const res = await handler(new Request("http://hook.local", { method: "POST", body }));
    expect(res.status).toBe(200);
    expect(events).toEqual([{ tags: [taskTag("a1", handle.taskId)] }]);
  });
});
