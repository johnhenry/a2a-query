// Client-side absolute deadlines (`sendMessage(..., { deadline })`). One time
// budget covers the send, its retries, and the observation of the task it
// creates. Purely local: nothing about the deadline goes on the wire.

/** Longest delay setTimeout honors; anything larger fires immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Rejection for a `sendMessage()` or `TaskHandle.result()` whose `deadline`
 * passed. It says only that this client stopped waiting: the agent was not
 * asked to cancel, and the task may still be running.
 */
export class DeadlineExceededError extends Error {
  constructor(
    readonly agent: string,
    /** The deadline that passed (epoch ms). */
    readonly deadline: number,
    /** The task being observed; undefined when no reply to the send had arrived. */
    readonly taskId?: string,
  ) {
    super(
      taskId === undefined
        ? `deadline exceeded waiting for agent "${agent}" to reply to a send`
        : `deadline exceeded waiting for task ${taskId} on agent "${agent}"`,
    );
    this.name = "DeadlineExceededError";
  }
}

/** The clock behind one deadline: aborts `signal` once the wall clock reaches `at`. */
export class Deadline {
  private controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly agent: string,
    readonly at: number,
  ) {
    if (typeof at !== "number" || Number.isNaN(at)) {
      throw new TypeError("deadline must be a number (absolute time, epoch ms)");
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get passed(): boolean {
    return this.signal.aborted || Date.now() >= this.at;
  }

  error(taskId?: string): DeadlineExceededError {
    return new DeadlineExceededError(this.agent, this.at, taskId);
  }

  /** Start watching the clock; aborts synchronously when the deadline is already past. */
  arm(): void {
    clearTimeout(this.timer);
    if (this.signal.aborted) return;
    const left = this.at - Date.now();
    if (left <= 0) this.controller.abort(this.error());
    else this.timer = setTimeout(() => this.arm(), Math.min(left, MAX_TIMER_MS));
  }

  /** Stop watching, so a settled send or task leaves no timer behind. */
  disarm(): void {
    clearTimeout(this.timer);
  }

  /** `timeoutMs` for a broker gate: the time left, or undefined when a timer can't hold it. */
  gateTimeoutMs(): number | undefined {
    const left = Math.max(0, this.at - Date.now());
    return left > MAX_TIMER_MS ? undefined : left;
  }
}
