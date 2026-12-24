// A2AQuery — the reactive, cached, embeddable A2A client. Sits on the official
// @a2a-js/sdk Client (transports, wire, card resolution) and adds the stratum the
// SDK deliberately leaves out: a multi-agent registry/router (the SDK Client is
// single-endpoint), a TanStack-style cache over cards and tasks, poll-driven
// TaskHandles, and an approval broker for the protocol's paused task states
// (INPUT_REQUIRED / AUTH_REQUIRED — first-class human-in-the-loop resume points).

import {
  TaskState,
  type AgentCard,
  type Artifact,
  type Message,
  type Part,
  type StreamResponse,
  type Task,
  type TaskPushNotificationConfig,
} from "@a2a-js/sdk";
import {
  Client,
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from "@a2a-js/sdk/client";
import {
  InteractionBroker,
  StatusStore,
  runInterceptors,
  withRetry,
  type BaseDecision,
  type CacheEntry,
  type ConnectivityState,
  type DevtoolsSink,
  type Next,
  type Operation,
  type PeerStatus,
  type RequestInterceptor,
  type RetryPolicy,
} from "@johnhenry/agent-query-core";

import { artifactText as artifactTextOf, artifactsText } from "./artifacts.js";
import { A2ACache } from "./cache.js";
import { Deadline } from "./deadline.js";
import { agentTag, artifactTag, cardTag, taskTag, type A2AKey } from "./keys.js";
import { tapFetch, type A2AWireSummary } from "./wire.js";
import { x402Fetch, type X402Challenge } from "./x402.js";
import { x402Interceptor, type X402Decision } from "./x402Interceptor.js";

/** The broker decision shape for paused tasks: approve with the follow-up message. */
export interface InputDecision extends BaseDecision {
  /** The message to resume the task with (its taskId is filled in automatically). */
  message?: Message;
}

/**
 * Compact, serializable devtools events a2a-query emits into a `DevtoolsSink`
 * (e.g. the core's `DevtoolsHub`). Task states are emitted as their enum
 * *names* (`"TASK_STATE_WORKING"`) so timelines read without a decoder ring.
 */
export type A2ADevtoolsEvent =
  /** A message hit the wire successfully (initial send or a paused-task resume). */
  | { type: "a2a:send"; agent: string; taskId?: string; messageId: string }
  /** An observed task changed state (emitted on CHANGE, not on every poll). */
  | { type: "a2a:task-status"; agent: string; taskId: string; state: string }
  /** A new artifact appeared on an observed task. */
  | { type: "a2a:artifact"; agent: string; taskId: string; artifactId: string }
  /** The interaction broker resolved a paused-state gate. */
  | { type: "a2a:gate"; agent: string; taskId: string; kind: "input" | "auth"; outcome: "approve" | "deny" }
  /** The agent card was refetched from the wire. */
  | { type: "a2a:card-refresh"; agent: string }
  /** A pushed (webhook) event was folded into the cache. */
  | { type: "a2a:push"; agent: string; taskId: string; payload: "task" | "statusUpdate" | "artifactUpdate" }
  /**
   * An `artifactUpdate(append: true)` was dropped because the artifact hit
   * `maxArtifactParts`/`maxArtifactBytes` (see `A2AQueryConfig`) — a remote
   * agent streaming an endless append sequence can't grow this artifact's
   * `parts` without bound. `parts`/`bytes` are the accumulated totals AFTER
   * the drop (i.e. the cap), not including the rejected increment.
   */
  | { type: "a2a:artifact-capped"; agent: string; taskId: string; artifactId: string; parts: number; bytes: number }
  /**
   * A streaming lifecycle edge for an observed task: the initial send stream
   * opened, a resubscribe (re)attached, the stream dropped mid-flight, or the
   * handle gave up on streaming and fell back to polling.
   */
  | { type: "a2a:stream"; agent: string; taskId: string; phase: "open" | "resubscribe" | "drop" | "fallback" }
  /** The agent's connectivity state changed (mirrors the StatusStore). */
  | { type: "a2a:status"; agent: string; state: ConnectivityState }
  /**
   * A wire-level exchange summary (opt-in via `devtoolsWire`): one event per
   * direction, bodies summarized (method/taskId/sizes/status), never dumped.
   */
  | ({ type: "a2a:wire"; agent: string } & A2AWireSummary);

export interface AgentConfig {
  /** Base URL of the agent (card fetched from /.well-known/agent-card.json by default). */
  url: string;
  /** Custom card path, when the agent serves it elsewhere. */
  cardPath?: string;
  /** In-process/testing escape hatch: the fetch used for card resolution AND transport. */
  fetchImpl?: typeof fetch;
}

export interface A2AQueryConfig {
  agents: Record<string, AgentConfig>;
  /** Human-in-the-loop broker gating INPUT_REQUIRED / AUTH_REQUIRED resumes. */
  interactions?: InteractionBroker<InputDecision>;
  /**
   * Request interceptors (policy, tracing, x402 payment-gating, …) wrapping
   * the real wire operations: send, resume, poll, cancel, stream reattach.
   * Wraps OUTSIDE `attempt()`'s retry — a generic backoff retry must not
   * redundantly re-run policy/gate checks, and e.g. a 402 challenge must not
   * silently burn the retry budget. Absent/empty ⇒ zero behavior change
   * (calls go straight through, exactly as before this option existed).
   *
   * `op.args` is NOT threaded back into the call — the wire request is
   * already closed over its own params by the time an interceptor runs, so
   * this seam supports short-circuit / observe / deny / retry-gate (e.g.
   * x402's pay-and-retry), not argument mutation.
   */
  interceptors?: RequestInterceptor[];
  /**
   * x402 (HTTP 402 machine-native payments) pay-and-retry, verification/
   * simulation only — never signs or moves money, no key custody. Explicit
   * opt-in; when set, an `x402Interceptor` is appended to `interceptors`
   * automatically and wired to a 402-capturing fetch tap. `broker` is
   * typically the SAME `InteractionBroker` passed to `interactions` — one
   * consistent audit trail for both human-in-the-loop flows.
   */
  x402?: {
    enabled: boolean;
    broker: InteractionBroker<X402Decision>;
    /** Bounds the human "ask" wait on a queued challenge. Absent ⇒ wait forever. */
    timeoutMs?: number;
  };
  /** Poll cadence (ms) for task handles. Default 150. */
  taskPollMs?: number;
  /** Card cache freshness (ms). Default 5 minutes. */
  cardStaleTime?: number;
  /**
   * Per-agent connectivity store. Default: a fresh `StatusStore`. Inject one to
   * share a single store across several clients (multi-protocol dashboards).
   */
  status?: StatusStore;
  /**
   * Retry policy for transient failures on sends, task polls, and card fetches.
   * Absent ⇒ single-attempt behavior (no retries), exactly as before.
   *
   * Sends are retried as idempotent because a2a-query fixes the A2A `messageId`
   * BEFORE the first attempt and reuses it on every retry — the messageId IS
   * the idempotency key the receiving agent can dedupe on.
   */
  retry?: RetryPolicy;
  /** Devtools sink (e.g. the core's `DevtoolsHub`). Absent ⇒ zero emission. */
  devtools?: DevtoolsSink<A2ADevtoolsEvent>;
  /**
   * Task observation mode. `"auto"` (default): stream (`sendMessageStream` /
   * `resubscribeTask`) when the agent card advertises `capabilities.streaming`,
   * poll otherwise. `true`: same as `"auto"` (streaming still requires the
   * capability — the wire method is rejected without it). `false`: always poll.
   * Polling remains the fallback and the reconnect path either way; a dropped
   * stream degrades the agent's status and resubscribes (governed by `retry`),
   * falling back to the poll loop when resubscription fails.
   */
  streaming?: boolean | "auto";
  /**
   * Store task snapshots WITHOUT their inline `artifacts` (large outputs live
   * only under their own `{ kind: "artifact" }` cache entries, readable via the
   * artifact accessors and individually evictable). Default false: task
   * snapshots keep the server-truth inline list AND artifacts are mirrored to
   * their own entries.
   */
  detachArtifacts?: boolean;
  /**
   * Emit `a2a:wire` events to the devtools sink for every fetch exchange
   * (requests AND responses, summarized — bodies never dumped, SSE bodies
   * never consumed). Requires `devtools`; default false.
   */
  devtoolsWire?: boolean;
  /**
   * Cap on total accumulated `parts` an artifact may grow to via
   * `artifactUpdate(append: true)` streaming updates. A malicious/misbehaving
   * remote A2A agent could otherwise stream an endless sequence of appends
   * and grow `Task.artifacts[].parts` without bound. Once EITHER this or
   * `maxArtifactBytes` is reached, further appended parts for that artifact
   * are dropped (already-accumulated parts are kept as-is) and an
   * `a2a:artifact-capped` devtools event fires. Default 10,000.
   */
  maxArtifactParts?: number;
  /**
   * Cap on total accumulated part size (bytes, estimated) an artifact may
   * grow to via `artifactUpdate(append: true)`. Same drop-and-signal
   * behavior as `maxArtifactParts` once reached. Default 50MB.
   */
  maxArtifactBytes?: number;
}

/**
 * A webhook registration, client-side view: where the agent should POST task
 * updates, and the token it must echo back (`X-A2A-Notification-Token`) so
 * the receiver can authenticate the push. `id` names the config for later
 * get/delete; empty ⇒ the server assigns one.
 */
export interface PushConfigInit {
  /** The webhook URL the agent POSTs task updates to. */
  url: string;
  /** Per-task/session token the agent echoes back — the receiver's auth check. */
  token?: string;
  /** Config id (server assigns one when empty). */
  id?: string;
}

export interface SendOptions {
  /**
   * Register a push-notification webhook for the task this send creates
   * (rides the send itself via `configuration.taskPushNotificationConfig` —
   * no second round-trip; the A2A spec wants `taskId` empty on this path).
   * Requires the agent card to advertise `capabilities.pushNotifications`;
   * agents without it silently ignore the config (the SDK server drops it),
   * so pair registration with polling/streaming rather than replacing them.
   */
  push?: PushConfigInit;
  /**
   * Absolute time (epoch ms, e.g. `Date.now() + 30_000`) after which this
   * client stops waiting: `sendMessage()` or the handle's `result()` rejects
   * with a `DeadlineExceededError`. One budget covers the send, its retries,
   * and observing the task, including time spent paused for input.
   *
   * Client-only: nothing is written to the message or its metadata, and the
   * agent is NOT asked to cancel, so the task may keep running. Call the
   * handle's `cancel()` to stop it, or `task()` to observe it again. Absent ⇒
   * wait until the task settles.
   */
  deadline?: number;
}

/** Paused, non-terminal states a human can resume; terminal states settle handles. */
const PAUSED = new Set([TaskState.TASK_STATE_INPUT_REQUIRED, TaskState.TASK_STATE_AUTH_REQUIRED]);
const TERMINAL = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

export interface TaskHandle {
  taskId: string;
  agent: string;
  /** Latest cached snapshot (undefined only before the first write lands). */
  task(): Task | undefined;
  /** Observe live status updates (cache-backed). Returns unsubscribe. */
  subscribe(fn: (task: Task) => void): () => void;
  /** Resolves with the terminal COMPLETED task; rejects on FAILED/REJECTED/CANCELED. */
  result(): Promise<Task>;
  /** Resume a paused task with a follow-up message (taskId is attached). */
  respond(message: Message): Promise<void>;
  /** Ask the agent to cancel this task. */
  cancel(): Promise<void>;
  /** The task's artifacts, from their own cache entries (works with `detachArtifacts`). */
  artifacts(): Artifact[];
  /** One artifact by id, from its own cache entry. */
  artifact(artifactId: string): Artifact | undefined;
  /**
   * Text convenience over the Part oneofs: with an id, that artifact's text
   * parts concatenated; without, every artifact's text joined by newlines.
   */
  artifactText(artifactId?: string): string;
}

/** Client-side message id — fixed before the first attempt so retries reuse it. */
const newMessageId = (): string => crypto.randomUUID();

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Collision-safe map key for the per-task artifact-id index. */
const artifactIndexKey = (agent: string, taskId: string): string => JSON.stringify([agent, taskId]);

const stateName = (state: TaskState): string => TaskState[state] ?? String(state);

const DEFAULT_MAX_ARTIFACT_PARTS = 10_000;
const DEFAULT_MAX_ARTIFACT_BYTES = 50 * 1024 * 1024; // 50MB

/** A conservative byte-size estimate for one artifact Part — used only to enforce maxArtifactBytes. */
function partSize(part: Part): number {
  switch (part.content?.$case) {
    case "text":
      return part.content.value.length;
    case "raw":
      return part.content.value.length; // Buffer byte length
    case "url":
      return part.content.value.length;
    case "data":
      try {
        return JSON.stringify(part.content.value).length;
      } catch {
        return 0;
      }
    default:
      return 0;
  }
}

const partsSize = (parts: Part[]): number => parts.reduce((n, p) => n + partSize(p), 0);

export class A2AQuery {
  readonly cache: A2ACache;
  readonly interactions?: InteractionBroker<InputDecision>;
  /** Per-agent connectivity (versioned, subscribable). Shared when injected via config. */
  readonly status: StatusStore;
  private clients = new Map<string, Promise<Client>>();
  private resolvers = new Map<string, DefaultAgentCardResolver>();
  /** Per-task artifact ids in arrival order — the listing index for `artifacts()`. */
  private artifactIds = new Map<string, Set<string>>();
  /** Memoized wire-tapped fetches (one wrapper per agent when devtoolsWire is on). */
  private wireFetches = new Map<string, typeof fetch>();
  /** Most recently captured 402 challenge per agent — popped-on-read so it never
   *  leaks into an unrelated later failure on the same peer. */
  private lastX402Challenge = new Map<string, X402Challenge>();
  private cfg: A2AQueryConfig;
  private taskPollMs: number;
  private interceptors: RequestInterceptor[];

  constructor(cfg: A2AQueryConfig) {
    this.cfg = cfg;
    this.interactions = cfg.interactions;
    this.taskPollMs = cfg.taskPollMs ?? 150;
    this.interceptors = [...(cfg.interceptors ?? [])];
    if (cfg.x402?.enabled) {
      this.interceptors.push(
        x402Interceptor({
          enabled: true,
          broker: cfg.x402.broker,
          timeoutMs: cfg.x402.timeoutMs,
          popChallenge: (peer) => {
            const c = this.lastX402Challenge.get(peer);
            this.lastX402Challenge.delete(peer);
            return c;
          },
        }),
      );
    }
    this.cache = new A2ACache();
    this.status = cfg.status ?? new StatusStore();
  }

  agents(): string[] {
    return Object.keys(this.cfg.agents);
  }

  /** The underlying SDK Client for an agent (lazy; card resolved on first use). */
  client(agent: string): Promise<Client> {
    let p = this.clients.get(agent);
    if (!p) {
      const conf = this.cfg.agents[agent];
      if (!conf) throw new Error(`Unknown agent "${agent}"`);
      const fetchImpl = this.agentFetch(agent, conf);
      const factory = new ClientFactory(
        ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
          transports: [new JsonRpcTransportFactory({ fetchImpl })],
          cardResolver: new DefaultAgentCardResolver({ fetchImpl, path: conf.cardPath }),
          // Polling mode: sends return promptly with the (possibly non-terminal)
          // task; the TaskHandle owns the poll loop — the reactive-store model.
          clientConfig: { polling: true },
        }),
      );
      this.setStatus(agent, { state: "connecting" });
      p = factory.createFromUrl(conf.url, conf.cardPath).then((client) => {
        this.markReady(agent);
        void this.refreshCard(agent, client);
        return client;
      });
      this.clients.set(agent, p);
      // A failed connect (bad URL, unreachable card) must not poison the map
      // forever — drop the rejected promise so the next call can retry. The
      // evicted client is gone, not merely degraded: status goes "closed".
      p.catch((err) => {
        if (this.clients.get(agent) === p) {
          this.clients.delete(agent);
          this.setStatus(agent, { state: "closed", lastError: asError(err) });
        }
      });
    }
    return p;
  }

  // ── agent cards ───────────────────────────────────────────────────────────
  /** The agent's card, cached (cardStaleTime, default 5 min). Wire refetches are idempotent reads — retried per `retry` when configured. */
  async card(agent: string, opts: { refresh?: boolean } = {}): Promise<AgentCard> {
    const key: A2AKey = { kind: "card", agent };
    if (!opts.refresh && !this.cache.isStale(key)) return this.cache.getSnapshot(key)!.data as AgentCard;
    // Refetch through the card resolver: the SDK Client's getAgentCard() returns
    // its in-memory copy (except for extended cards), so a stale refresh must
    // go back to the well-known endpoint itself.
    const conf = this.cfg.agents[agent];
    if (!conf) throw new Error(`Unknown agent "${agent}"`);
    let resolver = this.resolvers.get(agent);
    if (!resolver) {
      resolver = new DefaultAgentCardResolver({ fetchImpl: this.agentFetch(agent, conf), path: conf.cardPath });
      this.resolvers.set(agent, resolver);
    }
    const card = await this.attempt(agent, () => resolver.resolve(conf.url, conf.cardPath), true);
    this.markReady(agent);
    this.emit({ type: "a2a:card-refresh", agent });
    this.writeCard(agent, card);
    return card;
  }

  /** Seed the card cache from the client's already-resolved card (no wire call). */
  private async refreshCard(agent: string, client: Client) {
    const card = await client.getAgentCard();
    this.writeCard(agent, card);
    return card;
  }

  private writeCard(agent: string, card: AgentCard): void {
    this.cache.write({ kind: "card", agent }, card, {
      tags: [cardTag(agent), agentTag(agent)],
      staleTime: this.cfg.cardStaleTime ?? 5 * 60_000,
    });
  }

  // ── resilience plumbing ───────────────────────────────────────────────────
  /**
   * Run a wire call under the configured retry policy (or single-attempt when
   * none). Threads status through: each scheduled retry marks the agent
   * `degraded` with the attempt count and the `retryAt` stamp; a final failure
   * leaves it `degraded` (the client object is still usable — eviction, which
   * is terminal, sets `closed` in `client()` instead and wins over this).
   * An aborted `signal` (a passed deadline) stops further attempts and leaves
   * the connectivity state alone: running out of time is not an agent failure.
   */
  private attempt<T>(agent: string, fn: () => Promise<T>, idempotent: boolean, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const policy = this.cfg.retry;
    const run = policy
      ? withRetry(() => fn(), policy, {
          idempotent,
          signal,
          onRetry: (err, attemptNo, delayMs) =>
            this.setStatus(agent, {
              state: "degraded",
              attempt: attemptNo + 1,
              retryAt: Date.now() + delayMs,
              lastError: asError(err),
            }),
        })
      : fn();
    return run.catch((err) => {
      if (signal?.aborted) {
        const cur = this.status.get(agent);
        // No retry is coming any more, so don't keep advertising one.
        if (cur?.retryAt !== undefined) this.setStatus(agent, { state: cur.state, retryAt: undefined });
        throw err;
      }
      // Connect failures evict the client and set "closed" first — keep that.
      if (this.status.get(agent)?.state !== "closed") {
        this.setStatus(agent, { state: "degraded", lastError: asError(err), retryAt: undefined });
      }
      throw err;
    });
  }

  /**
   * Run a real wire operation (send/resume/poll/cancel/stream-reattach) through
   * the interceptor onion, with `fn` as the innermost call — `fn` already
   * includes (or omits) `attempt()`'s retry wrapping exactly as the call site
   * did before this option existed, so adding interceptors never changes a
   * site's own retry behavior. `idempotent` is recorded on `op.state` for
   * interceptors that need to gate a retry-unsafe operation (e.g. x402) —
   * the same idempotency contract `attempt()` itself already enforces.
   */
  private runOp<T>(op: Operation, fn: () => Promise<T>, idempotent: boolean): Promise<T> {
    op.state.idempotent = idempotent;
    const exec: Next = () => fn() as Promise<unknown>;
    return (this.interceptors.length ? runInterceptors(this.interceptors, op, exec) : exec(op)) as Promise<T>;
  }

  /** A successful wire call: back to ready (attempt auto-resets, errors cleared). */
  private markReady(agent: string): void {
    this.setStatus(agent, { state: "ready", lastError: undefined, retryAt: undefined });
  }

  private setStatus(agent: string, partial: Partial<PeerStatus> & { state: ConnectivityState }): void {
    const prev = this.status.get(agent)?.state;
    this.status.set(agent, partial);
    if (prev !== partial.state) this.emit({ type: "a2a:status", agent, state: partial.state });
  }

  private emit(e: A2ADevtoolsEvent): void {
    this.cfg.devtools?.emit(e);
  }

  /**
   * The agent's effective fetch: the configured `fetchImpl` (or the global
   * fetch), wire-tapped into `a2a:wire` events when `devtoolsWire` is on.
   */
  private agentFetch(agent: string, conf: AgentConfig): typeof fetch | undefined {
    const needsX402 = this.cfg.x402?.enabled === true;
    const needsWireTap = !!this.cfg.devtoolsWire && !!this.cfg.devtools;
    if (!needsX402 && !needsWireTap) return conf.fetchImpl;
    let composed = this.wireFetches.get(agent);
    if (!composed) {
      let fetchImpl = conf.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
      // x402 capture sits CLOSEST to the raw fetch — it must see the real 402
      // response before anything else (the wire tap included) touches it.
      if (needsX402) fetchImpl = x402Fetch(fetchImpl, (challenge) => this.lastX402Challenge.set(agent, challenge));
      if (needsWireTap) fetchImpl = tapFetch(fetchImpl, (e) => this.emit({ type: "a2a:wire", agent, ...e }));
      composed = fetchImpl;
      this.wireFetches.set(agent, composed);
    }
    return composed;
  }

  // ── messages & tasks ──────────────────────────────────────────────────────
  /**
   * Send a message. A direct Message reply is returned as-is; a Task reply is
   * cached and wrapped in a poll-driven TaskHandle whose paused states route
   * through the broker.
   *
   * **Idempotency contract.** If `message.messageId` is empty, a2a-query generates
   * one client-side BEFORE the first attempt; either way the SAME messageId is
   * sent on every retry attempt (when a `retry` policy is configured). The A2A
   * messageId IS the idempotency key: an agent that already processed the id
   * can dedupe the duplicate delivery, which is what makes retrying a send safe.
   *
   * With `opts.deadline`, rejects with a `DeadlineExceededError` if no reply has
   * arrived by then; the returned handle's `result()` observes the same deadline.
   */
  async sendMessage(agent: string, message: Message, opts: SendOptions = {}): Promise<Message | TaskHandle> {
    const deadline = opts.deadline === undefined ? undefined : new Deadline(agent, opts.deadline);
    deadline?.arm();
    if (deadline?.signal.aborted) throw deadline.error(); // already past: don't send
    const requestOptions = deadline && { signal: deadline.signal };
    const outbound: Message = message.messageId ? message : { ...message, messageId: newMessageId() };
    const params = { tenant: "", message: outbound, configuration: sendConfiguration(opts), metadata: undefined };
    // One retried closure covers BOTH modes: a failed stream open is re-attempted
    // whole (fresh generator, same messageId — the dedupe key), exactly like a
    // failed unary send.
    const opening = this.runOp(
      { kind: "send", peer: agent, target: outbound.messageId, args: {}, state: {} },
      () =>
        this.attempt(
          agent,
          async (): Promise<
            | { kind: "unary"; result: Message | Task }
            | { kind: "stream"; gen: AsyncGenerator<StreamResponse, void, undefined>; first: IteratorResult<StreamResponse, void> }
          > => {
            const client = await this.client(agent);
            if (await this.wantsStream(client)) {
              const gen = client.sendMessageStream(params, requestOptions);
              // Pull the first event here so connect errors surface under the retry policy.
              return { kind: "stream", gen, first: await gen.next() };
            }
            return { kind: "unary", result: await client.sendMessage(params, requestOptions) };
          },
          true, // safe: the fixed messageId above is the dedupe key
          deadline?.signal,
        ),
      true, // safe: the fixed messageId above is the dedupe key
    );
    const opened = await (deadline
      ? raceDeadline(opening, deadline, (late) => {
          if (late.kind === "stream") void late.gen.return?.().catch(() => {});
        })
      : opening);
    this.markReady(agent);
    if (opened.kind === "unary") {
      const result = opened.result;
      this.emit({
        type: "a2a:send",
        agent,
        taskId: this.isTask(result) ? result.id : outbound.taskId || undefined,
        messageId: outbound.messageId,
      });
      if (this.isTask(result)) {
        this.writeTask(agent, result);
        return this.makeHandle(agent, result, undefined, deadline);
      }
      return result;
    }
    // Streaming: the first event decides the reply shape (the SDK server always
    // leads with the task — or a direct message for message-shaped replies).
    const payload = opened.first.done ? undefined : opened.first.value.payload;
    if (payload?.$case === "message") {
      await opened.gen.return?.();
      this.emit({ type: "a2a:send", agent, taskId: outbound.taskId || undefined, messageId: outbound.messageId });
      return payload.value;
    }
    if (payload?.$case !== "task") {
      await opened.gen.return?.();
      throw new Error(
        `agent "${agent}" opened a stream without a leading task event (got ${payload ? payload.$case : "nothing"})`,
      );
    }
    const task = payload.value;
    this.emit({ type: "a2a:send", agent, taskId: task.id, messageId: outbound.messageId });
    this.emit({ type: "a2a:stream", agent, taskId: task.id, phase: "open" });
    this.writeTask(agent, task);
    return this.makeHandle(agent, task, opened.gen, deadline);
  }

  /** Whether task observation should stream, given the config mode and the agent card. */
  private async wantsStream(client: Client): Promise<boolean> {
    if ((this.cfg.streaming ?? "auto") === false) return false;
    const card = await client.getAgentCard();
    return !!card.capabilities?.streaming;
  }

  /** A handle for an existing task (e.g. resumed from a stored id). */
  async task(agent: string, taskId: string): Promise<TaskHandle> {
    const task = await this.attempt(
      agent,
      async () => {
        const client = await this.client(agent);
        return client.getTask({ tenant: "", id: taskId, historyLength: undefined });
      },
      true, // read
    );
    this.markReady(agent);
    this.writeTask(agent, task);
    return this.makeHandle(agent, task);
  }

  /** Reactive snapshot access for hooks/dashboards. */
  taskSnapshot(agent: string, taskId: string): CacheEntry<unknown, A2AKey> | undefined {
    return this.cache.getSnapshot({ kind: "task", agent, taskId });
  }

  private isTask(r: Message | Task): r is Task {
    return typeof (r as Task).status === "object" && (r as Task).status !== null;
  }

  private writeTask(agent: string, task: Task): void {
    // Artifacts are mirrored to their own entries on every task write —
    // artifact-kind keys are the accessor/eviction surface either way.
    for (const artifact of task.artifacts ?? []) this.writeArtifact(agent, task.id, artifact);
    const data = this.cfg.detachArtifacts ? { ...task, artifacts: [] } : task;
    this.cache.write({ kind: "task", agent, taskId: task.id }, data, {
      tags: [taskTag(agent, task.id), agentTag(agent)],
      staleTime: this.taskPollMs,
    });
  }

  private writeArtifact(agent: string, taskId: string, artifact: Artifact): void {
    const indexKey = artifactIndexKey(agent, taskId);
    let ids = this.artifactIds.get(indexKey);
    if (!ids) this.artifactIds.set(indexKey, (ids = new Set()));
    ids.add(artifact.artifactId);
    this.cache.write({ kind: "artifact", agent, taskId, artifactId: artifact.artifactId }, artifact, {
      tags: [artifactTag(agent, taskId, artifact.artifactId), taskTag(agent, taskId), agentTag(agent)],
    });
  }

  /**
   * Merge an `artifactUpdate(append: true)` against the existing cached
   * artifact, capping total accumulated parts/bytes (see `maxArtifactParts`/
   * `maxArtifactBytes` on `A2AQueryConfig`) so an endless append stream from
   * a remote agent can't grow memory without bound. Once either cap would be
   * exceeded, the incoming parts for THIS update are dropped — the existing
   * accumulated parts are kept as-is — and an `a2a:artifact-capped` devtools
   * event fires so callers can detect/surface it. Non-append updates (a fresh
   * artifact, or `append: false`) always pass through untouched.
   */
  private mergeArtifact(agent: string, taskId: string, existing: Artifact | undefined, incoming: Artifact, append: boolean): Artifact {
    if (!existing || !append) return incoming;
    const maxParts = this.cfg.maxArtifactParts ?? DEFAULT_MAX_ARTIFACT_PARTS;
    const maxBytes = this.cfg.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
    const existingBytes = partsSize(existing.parts);
    const nextParts = existing.parts.length + incoming.parts.length;
    const nextBytes = existingBytes + partsSize(incoming.parts);
    if (nextParts > maxParts || nextBytes > maxBytes) {
      this.emit({
        type: "a2a:artifact-capped",
        agent,
        taskId,
        artifactId: incoming.artifactId,
        parts: existing.parts.length,
        bytes: existingBytes,
      });
      return { ...incoming, parts: existing.parts };
    }
    return { ...incoming, parts: [...existing.parts, ...incoming.parts] };
  }

  // ── artifacts ─────────────────────────────────────────────────────────────
  /** A task's artifacts, read from their own cache entries (insertion order). */
  artifacts(agent: string, taskId: string): Artifact[] {
    const ids = this.artifactIds.get(artifactIndexKey(agent, taskId));
    if (!ids) return [];
    const out: Artifact[] = [];
    for (const artifactId of ids) {
      const a = this.cache.getSnapshot({ kind: "artifact", agent, taskId, artifactId })?.data as Artifact | undefined;
      if (a) out.push(a);
    }
    return out;
  }

  /** One artifact by id, from its own cache entry. */
  artifact(agent: string, taskId: string, artifactId: string): Artifact | undefined {
    return this.cache.getSnapshot({ kind: "artifact", agent, taskId, artifactId })?.data as Artifact | undefined;
  }

  /** The raw cache entry for an artifact — subscribe to it for reactive reads. */
  artifactSnapshot(agent: string, taskId: string, artifactId: string): CacheEntry<unknown, A2AKey> | undefined {
    return this.cache.getSnapshot({ kind: "artifact", agent, taskId, artifactId });
  }

  /**
   * Evict a task's artifact entries (one, or all of them) — reclaim large
   * outputs after consuming them. The task snapshot itself stays. Note a still-
   * observed task re-mirrors artifacts on its next write; eviction is for
   * settled tasks (or pair it with `detachArtifacts` for one-copy storage).
   */
  evictArtifacts(agent: string, taskId: string, artifactId?: string): void {
    const indexKey = artifactIndexKey(agent, taskId);
    const ids = this.artifactIds.get(indexKey);
    if (!ids) return;
    for (const id of artifactId ? [artifactId] : [...ids]) {
      this.cache.remove({ kind: "artifact", agent, taskId, artifactId: id });
      ids.delete(id);
    }
    if (ids.size === 0) this.artifactIds.delete(indexKey);
  }

  // ── push notifications ────────────────────────────────────────────────────
  /**
   * Register a webhook for an EXISTING task via the
   * `CreateTaskPushNotificationConfig` RPC (for new tasks, prefer
   * `sendMessage(..., { push })` — it rides the send). Requires the agent to
   * advertise `capabilities.pushNotifications` (the SDK server rejects the
   * RPC otherwise). Retried under the `retry` policy only when `cfg.id` is
   * caller-set (a fixed id makes re-creation idempotent; an empty id would
   * mint a duplicate config per attempt).
   */
  async registerPush(agent: string, taskId: string, cfg: PushConfigInit): Promise<TaskPushNotificationConfig> {
    const created = await this.attempt(
      agent,
      async () => {
        const client = await this.client(agent);
        return client.createTaskPushNotificationConfig({
          tenant: "",
          id: cfg.id ?? "",
          taskId,
          url: cfg.url,
          token: cfg.token ?? "",
          authentication: undefined,
        });
      },
      cfg.id !== undefined, // fixed id ⇒ idempotent re-create; empty id would mint duplicates
    );
    this.markReady(agent);
    return created;
  }

  /**
   * Fold one pushed event (a webhook body) into the SAME cache entries the
   * poll and stream drivers write — task snapshots, artifact mirror entries,
   * `a2a:push` devtools events. Returns the touched taskId (undefined for
   * standalone messages, which carry no task state). This is the raw fold;
   * `createWebhookHandler` wraps it with auth + the family-rule getTask
   * reconcile (pushes can arrive out of order or duplicated — never treat
   * the fold as authoritative).
   *
   * After the write, `cache.onExternalInvalidate` listeners get the touched
   * task and artifact tags. The written entries are not marked stale.
   */
  ingestPush(agent: string, ev: StreamResponse): string | undefined {
    const p = ev.payload;
    if (!p) return undefined;
    const current = (taskId: string): Task =>
      (this.cache.getSnapshot({ kind: "task", agent, taskId })?.data as Task | undefined) ?? {
        // First contact via push (a disconnected receiver): a minimal shell
        // the reconcile read replaces with server truth.
        id: taskId,
        contextId: "",
        status: undefined,
        artifacts: [],
        history: [],
        metadata: undefined,
      };
    switch (p.$case) {
      case "task":
        this.writeTask(agent, p.value);
        this.emit({ type: "a2a:push", agent, taskId: p.value.id, payload: "task" });
        this.notifyPushed(agent, p.value.id, (p.value.artifacts ?? []).map((a) => a.artifactId));
        return p.value.id;
      case "statusUpdate": {
        const { taskId } = p.value;
        if (!taskId) return undefined;
        const cur = current(taskId);
        // Same fold as the stream driver: status over the snapshot, artifacts
        // reassembled from their entries (the canonical copy).
        const artifacts = this.cfg.detachArtifacts ? [] : this.artifacts(agent, taskId);
        this.writeTask(agent, { ...cur, status: p.value.status ?? cur.status, artifacts });
        this.emit({ type: "a2a:push", agent, taskId, payload: "statusUpdate" });
        this.notifyPushed(agent, taskId);
        return taskId;
      }
      case "artifactUpdate": {
        const { taskId, artifact: incoming } = p.value;
        if (!taskId || !incoming) return taskId || undefined;
        const existing = this.artifact(agent, taskId, incoming.artifactId);
        const merged = this.mergeArtifact(agent, taskId, existing, incoming, !!p.value.append);
        const list = this.artifacts(agent, taskId);
        const at = list.findIndex((a) => a.artifactId === merged.artifactId);
        const artifacts = at < 0 ? [...list, merged] : list.map((a, i) => (i === at ? merged : a));
        this.writeTask(agent, { ...current(taskId), artifacts });
        this.emit({ type: "a2a:push", agent, taskId, payload: "artifactUpdate" });
        this.notifyPushed(agent, taskId, [incoming.artifactId]);
        return taskId;
      }
      case "message":
        return undefined; // agent chatter — no task state to fold
    }
  }

  /** Announce a folded push to `cache.onExternalInvalidate` listeners. */
  private notifyPushed(agent: string, taskId: string, artifactIds: string[] = []): void {
    this.cache.notifyExternalInvalidate({
      tags: [taskTag(agent, taskId), ...artifactIds.map((id) => artifactTag(agent, taskId, id))],
    });
  }

  private makeHandle(
    agent: string,
    seed: Task,
    initialStream?: AsyncGenerator<StreamResponse, void, undefined>,
    deadline?: Deadline,
  ): TaskHandle {
    const key: A2AKey = { kind: "task", agent, taskId: seed.id };
    let loop: Promise<void> | undefined;
    let settled = false;
    /**
     * Broker re-prompt guard. The broker is prompted only on a *transition into*
     * a paused state: once prompted, the handle stays quiet while the task sits
     * in that same state across polls (the agent may take several polls to
     * process a resume), and re-arms only after observing the task leave it.
     * A different paused state (INPUT_REQUIRED → AUTH_REQUIRED) is a new pause.
     */
    let lastState: TaskState | undefined;
    /** Single-flight guard: at most one broker gate() in flight per handle. */
    let brokerInflight: Promise<void> | undefined;
    /** Devtools change-tracking: last emitted state + artifact ids already seen. */
    let lastEmittedState: TaskState | undefined;
    const seenArtifacts = new Set<string>();
    let resolveResult!: (t: Task) => void;
    let rejectResult!: (e: unknown) => void;
    const result = new Promise<Task>((res, rej) => ((resolveResult = res), (rejectResult = rej)));
    result.catch(() => {}); // callers may never ask for the result
    const requestOptions = deadline && { signal: deadline.signal };

    /** Emit devtools events for state CHANGES and newly-arrived artifacts only. */
    const observe = (task: Task): void => {
      if (!this.cfg.devtools) return;
      const state = task.status?.state;
      if (state !== undefined && state !== lastEmittedState) {
        lastEmittedState = state;
        this.emit({ type: "a2a:task-status", agent, taskId: task.id, state: stateName(state) });
      }
      // Artifact entries are the canonical listing (inline task.artifacts is
      // empty under detachArtifacts); at observe() time they are already mirrored.
      for (const artifact of this.artifacts(agent, task.id)) {
        const id = artifact.artifactId;
        if (id && !seenArtifacts.has(id)) {
          seenArtifacts.add(id);
          this.emit({ type: "a2a:artifact", agent, taskId: task.id, artifactId: id });
        }
      }
    };
    observe(seed);

    const settle = (task: Task): boolean => {
      if (settled) return true;
      const state = task.status?.state;
      if (state === TaskState.TASK_STATE_COMPLETED) {
        settled = true;
        resolveResult(task);
      } else if (state !== undefined && TERMINAL.has(state)) {
        settled = true;
        const verb =
          state === TaskState.TASK_STATE_CANCELED
            ? "was canceled"
            : state === TaskState.TASK_STATE_REJECTED
              ? "was rejected"
              : "failed";
        // Surface the server's error detail (status message text) when present.
        const detail = statusMessageText(task);
        rejectResult(new Error(`task ${task.id} ${verb}${detail ? `: ${detail}` : ""}`));
      }
      return settled;
    };

    /** The deadline passed: stop observing, unless the cache already holds a terminal state. */
    const expire = (): void => {
      if (settle(currentTask())) return;
      settled = true;
      rejectResult(deadline!.error(seed.id));
    };

    /**
     * Resume sends share the send idempotency contract: the messageId is fixed
     * before the first attempt and reused across retries (see `sendMessage`).
     */
    const respond = async (message: Message): Promise<void> => {
      const current = (this.cache.getSnapshot(key)?.data as Task | undefined) ?? seed;
      const currentState = current.status?.state;
      if (deadline?.passed && !(currentState !== undefined && TERMINAL.has(currentState))) {
        throw deadline.error(seed.id);
      }
      if (settled || (currentState !== undefined && TERMINAL.has(currentState))) {
        throw new Error(
          `task ${seed.id} is already terminal (${currentState !== undefined ? TaskState[currentState] : "settled"}); cannot respond`,
        );
      }
      const followUp: Message = {
        ...message,
        taskId: seed.id,
        messageId: message.messageId || newMessageId(),
      };
      const res = await this.runOp(
        { kind: "resume", peer: agent, target: seed.id, args: {}, state: {} },
        () =>
          this.attempt(
            agent,
            async () => {
              const client = await this.client(agent);
              return client.sendMessage({ tenant: "", message: followUp, configuration: undefined, metadata: undefined });
            },
            true, // fixed messageId above is the dedupe key
          ),
        true, // fixed messageId above is the dedupe key
      );
      this.markReady(agent);
      this.emit({ type: "a2a:send", agent, taskId: seed.id, messageId: followUp.messageId });
      if (this.isTask(res)) this.writeTask(agent, res);
    };

    const maybeBroker = (task: Task): void => {
      const state = task.status?.state;
      const prev = lastState;
      if (state !== undefined) lastState = state;
      if (state === undefined || !PAUSED.has(state)) return;
      if (state === prev) return; // still parked in the same pause — already prompted
      if (brokerInflight) return; // single-flight: one gate at a time per handle
      if (!this.interactions) return; // app drives respond() manually via the cache state
      const type = state === TaskState.TASK_STATE_INPUT_REQUIRED ? "input-required" : "auth-required";
      const kind = state === TaskState.TASK_STATE_INPUT_REQUIRED ? ("input" as const) : ("auth" as const);
      brokerInflight = this.interactions
        // With a deadline, an unanswered prompt leaves the queue when it passes.
        .gate(type, agent, task, deadline ? { timeoutMs: deadline.gateTimeoutMs() } : undefined)
        .then(({ decision, timedOut }) => {
          if (timedOut) return undefined; // nobody decided
          this.emit({ type: "a2a:gate", agent, taskId: task.id, kind, outcome: decision.action });
          if (decision.action === "approve" && decision.message) {
            return respond(decision.message).catch(() => {});
          }
          return undefined;
        })
        .catch(() => {})
        .finally(() => {
          brokerInflight = undefined;
        });
    };

    // A transiently-failing poll is retried per the policy (idempotent read)
    // INSTEAD of settling the handle; only exhaustion reaches the loop's catch.
    // Retries happen inside ONE pollOnce() call, so pause tracking (maybeBroker)
    // still sees each successfully-observed state exactly once — a retried poll
    // cannot double-prompt the broker.
    const pollOnce = async (): Promise<Task> => {
      const task = await this.runOp(
        { kind: "poll", peer: agent, target: seed.id, args: {}, state: {} },
        () =>
          this.attempt(
            agent,
            async () => {
              const client = await this.client(agent);
              return client.getTask({ tenant: "", id: seed.id, historyLength: undefined }, requestOptions);
            },
            true, // read
            deadline?.signal,
          ),
        true, // read
      );
      this.markReady(agent);
      return task;
    };

    /**
     * The ONE per-observation application step, shared by the poll loop and the
     * stream loop: cache write → devtools change detection → settle → broker
     * gating. Returns true once the handle has settled.
     */
    const applyTask = (task: Task): boolean => {
      this.writeTask(agent, task);
      observe(task);
      if (settle(task)) return true;
      maybeBroker(task);
      return false;
    };

    const currentTask = (): Task => (this.cache.getSnapshot(key)?.data as Task | undefined) ?? seed;

    /** Fold one stream event into the SAME task snapshot the poll loop writes. */
    const applyStreamEvent = (ev: StreamResponse): boolean => {
      const p = ev.payload;
      if (!p) return settled;
      switch (p.$case) {
        case "task":
          return applyTask(p.value);
        case "statusUpdate": {
          // Fold the status over the snapshot, but reassemble artifacts from
          // their entries (the canonical copy): a concurrent write of a
          // server-returned task with a partial inline list (e.g. respond()'s
          // WORKING reply) must not make a terminal fold settle without the
          // artifacts the stream already delivered.
          const cur = currentTask();
          const artifacts = this.cfg.detachArtifacts ? [] : this.artifacts(agent, seed.id);
          return applyTask({ ...cur, status: p.value.status ?? cur.status, artifacts });
        }
        case "artifactUpdate": {
          const incoming = p.value.artifact;
          if (!incoming) return settled;
          // Merge against the artifact ENTRY (the canonical copy — inline task
          // artifacts are empty under detachArtifacts), then upsert in place.
          const existing = this.artifact(agent, seed.id, incoming.artifactId);
          const merged = this.mergeArtifact(agent, seed.id, existing, incoming, !!p.value.append);
          const list = this.artifacts(agent, seed.id);
          const at = list.findIndex((a) => a.artifactId === merged.artifactId);
          const artifacts = at < 0 ? [...list, merged] : list.map((a, i) => (i === at ? merged : a));
          return applyTask({ ...currentTask(), artifacts });
        }
        case "message":
          return settled; // agent chatter mid-stream — not task state
      }
    };

    /** FAMILY RULE: a full getTask read, reconverging the cache to server truth. */
    const reconcile = async (): Promise<boolean> => applyTask(await pollOnce());

    /**
     * Stream-driven observation. Consumes the initial send stream when given,
     * then loops resubscribe → reconcile → consume. Returns true when the
     * handle settled on the stream path; false ⇒ the caller falls back to the
     * poll loop (resubscription failed even under the retry policy). Reconcile
     * failures (retry-exhausted reads) propagate and settle the handle, exactly
     * like a failed poll.
     */
    const runStream = async (initial?: AsyncGenerator<StreamResponse, void, undefined>): Promise<boolean> => {
      let gen = initial;
      for (;;) {
        if (!gen) {
          // Reconcile BEFORE resubscribing: the task may have settled during the
          // gap (servers reject resubscription to terminal tasks).
          if (await reconcile()) return true;
          try {
            gen = await this.runOp(
              { kind: "stream", peer: agent, target: seed.id, args: {}, state: {} },
              () =>
                this.attempt(
                  agent,
                  async () => {
                    const client = await this.client(agent);
                    const g = client.resubscribeTask({ tenant: "", id: seed.id }, requestOptions);
                    // Pull the first event (the current task) here so connect errors
                    // surface under the retry policy.
                    const first = await g.next();
                    if (!first.done) applyStreamEvent(first.value);
                    return g;
                  },
                  true, // read-shaped: attaching to an existing task
                  deadline?.signal,
                ),
              true, // read-shaped: attaching to an existing task
            );
          } catch {
            if (settled) return true; // deadline passed while reattaching
            this.emit({ type: "a2a:stream", agent, taskId: seed.id, phase: "fallback" });
            return false; // retry policy exhausted — poll from here on
          }
          this.markReady(agent);
          this.emit({ type: "a2a:stream", agent, taskId: seed.id, phase: "resubscribe" });
          // FAMILY RULE: after any resume/resubscribe, do a full getTask
          // reconcile — never assume the gap was empty.
          if (await reconcile()) {
            await gen.return?.();
            return true;
          }
        }
        try {
          for await (const ev of gen) {
            if (applyStreamEvent(ev)) {
              await gen.return?.();
              return true;
            }
          }
          // Graceful end without a terminal state (e.g. the executor's turn
          // ended on a pause): reconcile, breathe, resubscribe.
          gen = undefined;
          if (await reconcile()) return true;
          await sleep(this.taskPollMs);
          if (settled) return true; // deadline passed while waiting
        } catch (err) {
          if (settled) return true; // deadline passed: we closed the stream, it did not drop
          // Mid-stream drop: degrade honestly, then loop back into resubscribe.
          this.emit({ type: "a2a:stream", agent, taskId: seed.id, phase: "drop" });
          this.setStatus(agent, { state: "degraded", lastError: asError(err), retryAt: undefined });
          gen = undefined;
        }
      }
    };

    const ensureLoop = (): void => {
      if (loop || settled) return;
      loop = (async () => {
        if (settle(seed)) return;
        if (deadline) {
          deadline.signal.addEventListener("abort", expire, { once: true });
          void result.catch(() => {}).then(() => deadline.disarm());
          deadline.arm();
          if (deadline.signal.aborted) {
            expire(); // it may have aborted before the listener was attached
            void initialStream?.return?.().catch(() => {});
            return;
          }
        }
        maybeBroker(seed);
        let stream = initialStream;
        initialStream = undefined;
        let streaming = stream !== undefined;
        if (!streaming && (this.cfg.streaming ?? "auto") !== false) {
          // Handles without a live stream (q.task(), unary sends) still stream
          // when the card allows it — via resubscribeTask.
          try {
            streaming = await this.wantsStream(await this.client(agent));
          } catch {
            streaming = false; // client creation failures surface on the wire calls below
          }
        }
        if (streaming) {
          try {
            if (await runStream(stream)) return;
          } catch (err) {
            settled = true;
            rejectResult(err);
            return;
          }
          stream = undefined; // fell back: continue into the poll loop
        }
        for (;;) {
          let task: Task;
          try {
            task = await pollOnce();
          } catch (err) {
            settled = true;
            rejectResult(err);
            return;
          }
          if (applyTask(task)) return;
          await sleep(this.taskPollMs);
          if (settled) return; // deadline passed while waiting
        }
      })();
    };
    // A live stream is already consuming server resources — drive it eagerly.
    // (Poll-mode handles stay lazy: the loop starts on result()/subscribe().)
    if (initialStream) ensureLoop();

    return {
      taskId: seed.id,
      agent,
      task: () => this.cache.getSnapshot(key)?.data as Task | undefined,
      subscribe: (fn) => {
        ensureLoop();
        return this.cache.subscribe(key, () => {
          const t = this.cache.getSnapshot(key)?.data as Task | undefined;
          if (t) fn(t);
        });
      },
      result: () => {
        ensureLoop();
        return result;
      },
      artifacts: () => this.artifacts(agent, seed.id),
      artifact: (artifactId: string) => this.artifact(agent, seed.id, artifactId),
      artifactText: (artifactId?: string) => {
        if (artifactId !== undefined) {
          const a = this.artifact(agent, seed.id, artifactId);
          return a ? artifactTextOf(a) : "";
        }
        return artifactsText(this.artifacts(agent, seed.id));
      },
      respond,
      cancel: async () => {
        const task = await this.runOp(
          { kind: "cancel", peer: agent, target: seed.id, args: {}, state: {} },
          async () => {
            const client = await this.client(agent);
            try {
              return await client.cancelTask({ tenant: "", id: seed.id, metadata: undefined });
            } catch (err) {
              // Canceling an already-terminal task is a server-side error in the
              // SDK; refresh the snapshot instead of bubbling when settled.
              let refreshed: Task;
              try {
                refreshed = await client.getTask({ tenant: "", id: seed.id, historyLength: undefined });
              } catch {
                throw err;
              }
              const state = refreshed.status?.state;
              if (state === undefined || !TERMINAL.has(state)) throw err;
              return refreshed;
            }
          },
          true, // canceling (or re-checking) an already-terminal task is a safe no-op
        );
        this.writeTask(agent, task);
        observe(task);
      },
    };
  }
}

/**
 * Wait for `opening` until the deadline. Losing the race rejects at once; the
 * abandoned operation is left to end on its own (its signal is aborted) and
 * `discard` releases a result that arrives anyway.
 */
async function raceDeadline<T>(opening: Promise<T>, deadline: Deadline, discard: (late: T) => void): Promise<T> {
  const { signal } = deadline;
  let onAbort!: () => void;
  const expired = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([opening, expired]);
  } catch (err) {
    if (!signal.aborted) throw err;
    opening.then(discard, () => {});
    throw signal.reason; // not whatever the transport made of the abort
  } finally {
    signal.removeEventListener("abort", onAbort);
    deadline.disarm();
  }
}

/**
 * The send configuration for optional per-send features (today: push
 * registration). Undefined when no feature is engaged — the SDK client then
 * applies its own defaults untouched.
 */
function sendConfiguration(opts: SendOptions) {
  if (!opts.push) return undefined;
  return {
    acceptedOutputModes: [],
    // Per spec, taskId stays empty when the config rides a SendMessage.
    taskPushNotificationConfig: {
      tenant: "",
      id: opts.push.id ?? "",
      taskId: "",
      url: opts.push.url,
      token: opts.push.token ?? "",
      authentication: undefined,
    },
    historyLength: undefined,
    // Matches the SDK client's polling mode (clientConfig.polling = true).
    // The client only fills this field when unset (`??=`), so it must be
    // explicit here — a default `false` would flip the send into blocking
    // mode and stall until the task settles.
    returnImmediately: true,
  };
}

/** Text of the message attached to a task's status, if any (server error detail). */
function statusMessageText(task: Task): string {
  const parts = task.status?.message?.parts ?? [];
  return parts
    .map((p) => (p.content?.$case === "text" ? String(p.content.value) : ""))
    .filter(Boolean)
    .join(" ");
}
