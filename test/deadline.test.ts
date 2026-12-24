// sendMessage(..., { deadline }): one client-side budget over the send, its
// retries and the poll/stream observation. The client only stops waiting; the
// agent never hears about it.

import { describe, it, expect } from "vitest";
import { TaskState, type AgentCard, type Task } from "@a2a-js/sdk";
import {
  A2AQuery,
  DeadlineExceededError,
  DevtoolsHub,
  InteractionBroker,
  type A2ADevtoolsEvent,
  type A2AQueryConfig,
  type InputDecision,
  type TaskHandle,
} from "../src/index.js";
import {
  MockA2AAgent,
  askThenEchoExecutor,
  echoExecutor,
  flakyFetchImpl,
  pacedStreamingExecutor,
  type AgentExecutor,
} from "../src/testing/mockAgent.js";
import { countCalls, msg, setup, tick } from "./helpers.js";

type Extra = Partial<A2AQueryConfig> & { stream?: boolean; wrap?: (mock: MockA2AAgent) => typeof fetch };

function make(executor: AgentExecutor, { stream, wrap, ...cfg }: Extra = {}) {
  const mock = new MockA2AAgent(
    executor,
    stream ? { card: { capabilities: { streaming: true } } as Partial<AgentCard> } : {},
  );
  const q = new A2AQuery({
    agents: { a1: { url: mock.url, fetchImpl: wrap?.(mock) ?? mock.fetchImpl } },
    taskPollMs: 15,
    ...cfg,
  });
  return { mock, q };
}

/** Never settles: runs a very long time. */
const slow = () => pacedStreamingExecutor({ chunks: ["a", "b"], stepMs: 3_000 });

const caught = (p: Promise<unknown>): Promise<unknown> => p.then(() => "resolved", (e: unknown) => e);

const wireCalls = (mock: MockA2AAgent) => mock.callLog.filter((c) => c.method !== "GetAgentCard").length;

describe("deadline: polling", () => {
  it("rejects result() with a typed error, stops polling, and does not cancel the task", async () => {
    // Paused for good: no broker, nobody responds.
    const { mock, q } = setup(askThenEchoExecutor());
    // Long enough for a cold first send on a busy machine, so polling does start.
    const deadline = Date.now() + 500;
    const handle = (await q.sendMessage("a1", msg("go"), { deadline })) as TaskHandle;
    const err = (await caught(handle.result())) as DeadlineExceededError;

    expect(err).toBeInstanceOf(DeadlineExceededError);
    expect(err).toMatchObject({ name: "DeadlineExceededError", agent: "a1", taskId: handle.taskId, deadline });
    expect(Date.now()).toBeGreaterThanOrEqual(deadline);
    expect(countCalls(mock, "GetTask")).toBeGreaterThan(0);

    const before = wireCalls(mock);
    await tick(60);
    expect(wireCalls(mock)).toBe(before);
    expect(countCalls(mock, "CancelTask")).toBe(0);
    expect(q.status.get("a1")?.state).toBe("ready");
    // The snapshot stays readable, and a fresh handle can pick the task up again.
    expect(handle.task()?.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const again = await q.task("a1", handle.taskId);
    await again.respond(msg("late answer"));
    expect((await again.result()).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it("a task that settles in time resolves normally", async () => {
    const { q } = setup(echoExecutor());
    const handle = (await q.sendMessage("a1", msg("hi"), { deadline: Date.now() + 5_000 })) as TaskHandle;
    expect((await handle.result()).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it("accepts a deadline beyond the setTimeout range", async () => {
    const { q } = setup(askThenEchoExecutor());
    const handle = (await q.sendMessage("a1", msg("hi"), { deadline: Date.now() + 2 ** 40 })) as TaskHandle;
    const result = handle.result();
    await tick(40);
    await handle.respond(msg("x"));
    expect((await result).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it("result() first asked for after the deadline rejects without polling, unless the task is known to be done", async () => {
    const { mock, q } = setup(askThenEchoExecutor());
    const send = async () => (await q.sendMessage("a1", msg("go"), { deadline: Date.now() + 40 })) as TaskHandle;
    const paused = await send();
    const done = await send();
    q.ingestPush("a1", {
      payload: { $case: "task", value: { ...done.task()!, status: { state: TaskState.TASK_STATE_COMPLETED } } as Task },
    });
    await tick(60);
    const before = wireCalls(mock);
    expect(await caught(paused.result())).toBeInstanceOf(DeadlineExceededError);
    expect((await done.result()).status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(wireCalls(mock)).toBe(before);
  });

  it("respond() after the deadline rejects with the same error and sends nothing", async () => {
    const { mock, q } = setup(askThenEchoExecutor());
    const handle = (await q.sendMessage("a1", msg("go"), { deadline: Date.now() + 40 })) as TaskHandle;
    await tick(60);
    expect(await caught(handle.respond(msg("late")))).toBeInstanceOf(DeadlineExceededError);
    expect(countCalls(mock, "SendMessage")).toBe(1);
  });

  it("withdraws an unanswered broker prompt", async () => {
    const broker = new InteractionBroker<InputDecision>();
    const hub = new DevtoolsHub<A2ADevtoolsEvent>();
    const { q } = make(askThenEchoExecutor(), { interactions: broker, devtools: hub });
    const handle = (await q.sendMessage("a1", msg("go"), { deadline: Date.now() + 80 })) as TaskHandle;
    const result = caught(handle.result());
    await tick(30);
    expect(broker.list()).toHaveLength(1);
    expect(await result).toBeInstanceOf(DeadlineExceededError);
    await tick(20);
    expect(broker.list()).toHaveLength(0);
    expect(broker.auditLog().at(-1)).toMatchObject({ outcome: "error", reason: "timeout" });
    expect(hub.events().some((e) => e.type === "a2a:gate")).toBe(false);
  });
});

describe("deadline: streaming", () => {
  it("rejects mid-stream without reporting a drop, and aborts the request", async () => {
    const hub = new DevtoolsHub<A2ADevtoolsEvent>();
    const signals: (AbortSignal | null | undefined)[] = [];
    const { mock, q } = make(slow(), {
      stream: true,
      devtools: hub,
      // Behaves like real fetch: aborting errors the open body.
      wrap: (mock) => async (input, init) => {
        const res = await mock.fetchImpl(input, init);
        if (!(res.headers.get("content-type") ?? "").includes("event-stream")) return res;
        signals.push(init?.signal);
        const body = res.body!.pipeThrough(new TransformStream(), { signal: init!.signal! });
        return new Response(body, { headers: res.headers });
      },
    });
    const handle = (await q.sendMessage("a1", msg("go"), { deadline: Date.now() + 80 })) as TaskHandle;
    expect(await caught(handle.result())).toMatchObject({ name: "DeadlineExceededError", taskId: handle.taskId });
    await tick(40);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(hub.events().flatMap((e) => (e.type === "a2a:stream" ? [e.phase] : []))).toEqual(["open"]);
    expect(q.status.get("a1")?.state).toBe("ready");
    expect(countCalls(mock, "CancelTask")).toBe(0);
    expect(countCalls(mock, "SubscribeToTask")).toBe(0);
  });

  it("stops the resubscribe loop of a paused streaming task", async () => {
    const { mock, q } = make(askThenEchoExecutor(), { stream: true });
    const handle = (await q.sendMessage("a1", msg("go"), { deadline: Date.now() + 100 })) as TaskHandle;
    expect(await caught(handle.result())).toBeInstanceOf(DeadlineExceededError);
    await tick(40);
    const before = wireCalls(mock);
    await tick(60);
    expect(wireCalls(mock)).toBe(before);
  });
});

describe("deadline: the send itself", () => {
  it("rejects without sending when already past", async () => {
    const { mock, q } = setup(echoExecutor());
    expect(await caught(q.sendMessage("a1", msg("x"), { deadline: Date.now() - 1 }))).toMatchObject({
      name: "DeadlineExceededError",
      taskId: undefined,
    });
    expect(mock.callLog).toHaveLength(0);
  });

  it.each([false, true])("rejects when the agent never replies (stream: %s)", async (stream) => {
    const { q } = make(echoExecutor(), {
      stream,
      wrap: (mock) => (input, init) => (init?.method === "POST" ? new Promise(() => {}) : mock.fetchImpl(input, init)),
    });
    const err = await caught(q.sendMessage("a1", msg("x"), { deadline: Date.now() + 50 }));
    expect(err).toBeInstanceOf(DeadlineExceededError);
    expect((err as DeadlineExceededError).taskId).toBeUndefined();
  });

  it("stops retrying at the deadline", async () => {
    const { mock, q } = make(echoExecutor(), {
      retry: { retries: 1_000, baseDelayMs: 10, factor: 1, jitter: false },
      wrap: (mock) => flakyFetchImpl(mock, { failFirst: Infinity, methods: ["SendMessage"] }),
    });
    expect(await caught(q.sendMessage("a1", msg("x"), { deadline: Date.now() + 80 }))).toBeInstanceOf(
      DeadlineExceededError,
    );
    const before = countCalls(mock, "SendMessage");
    expect(before).toBeGreaterThan(1);
    await tick(60);
    expect(countCalls(mock, "SendMessage")).toBe(before);
    expect(q.status.get("a1")?.retryAt).toBeUndefined();
  });

  it("a send that fails before the deadline keeps its own error", async () => {
    const { q } = make(echoExecutor(), { wrap: (mock) => flakyFetchImpl(mock, { failFirst: 1, methods: ["SendMessage"] }) });
    await expect(q.sendMessage("a1", msg("x"), { deadline: Date.now() + 5_000 })).rejects.toThrow("fetch failed");
  });

  it("rejects NaN instead of treating it as no deadline", async () => {
    const { q } = setup(echoExecutor());
    await expect(q.sendMessage("a1", msg("x"), { deadline: NaN })).rejects.toThrow(TypeError);
  });
});

describe("deadline: wire format", () => {
  it.each([false, true])("sends exactly the same params with and without a deadline (stream: %s)", async (stream) => {
    const sent = async (opts?: { deadline: number }) => {
      const { mock, q } = make(echoExecutor(), { stream });
      const handle = (await q.sendMessage("a1", { ...msg("same"), messageId: "m-fixed" }, opts)) as TaskHandle;
      await handle.result();
      return JSON.stringify(mock.callLog.find((c) => c.method.startsWith("Send"))!.params);
    };
    const plain = await sent();
    expect(await sent({ deadline: Date.now() + 5_000 })).toBe(plain);
    expect(plain).not.toContain("deadline");
  });

  it("without a deadline no request carries an abort signal", async () => {
    const signals: unknown[] = [];
    const { q } = make(askThenEchoExecutor(), {
      wrap: (mock) => (input, init) => {
        if (init?.method === "POST") signals.push(init.signal);
        return mock.fetchImpl(input, init);
      },
    });
    const handle = (await q.sendMessage("a1", msg("go"))) as TaskHandle;
    const result = handle.result();
    await tick(40);
    await handle.respond(msg("x"));
    await result;
    expect(signals.length).toBeGreaterThan(2);
    expect(signals.every((s) => s === undefined)).toBe(true);
  });
});
