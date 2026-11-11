/**
 * Gives up on a model stream that has gone quiet, except while a tool that is
 * known to take minutes is running.
 *
 * The SDK's own chunk timeout can't tell the two apart: its timer keeps
 * running while a tool executes, so a run that may create a file needs a
 * chunk timeout of minutes, and then a stalled model also takes minutes to
 * notice. With this, such a run keeps the long SDK timeouts for the tool and
 * still stops after `idleMs` of silence at any other time.
 *
 * A tool counts as running from the moment its execute is called, not from
 * the moment the model names it: the model can stall between the two.
 */
export interface StreamIdleTimeout {
  /** Silence, in milliseconds, after which the run is stopped. */
  idleMs: number;
  /**
   * The longer silence allowed while waiting for a model round to begin: at
   * the start, and after the last tool of a round finishes. The provider may
   * queue the request before anything streams. Defaults to `idleMs`.
   */
  firstEventMs?: number;
  /** Tools that may run for longer than `idleMs` without the stream moving. */
  exemptTools: readonly string[];
}

export class StreamIdleWatchdog {
  private lastActivityAt: number;
  private readonly exemptInFlight = new Set<string>();
  private toolsInFlight = 0;
  private awaitingFirstEvent = true;
  private timer: ReturnType<typeof setInterval> | null = null;
  private fired = false;

  constructor(
    private readonly config: StreamIdleTimeout,
    private readonly onIdle: () => void,
    private readonly now: () => number = Date.now,
  ) {
    this.lastActivityAt = this.now();
  }

  start(checkEveryMs = 1000): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.check(), checkEveryMs);
    // Never the reason the process stays alive.
    this.timer.unref?.();
  }

  /**
   * The stream is between model rounds: one has just ended (its tools have
   * reported, or the step finished) or is about to begin. The provider gets
   * the longer wait until the next round's first output, unless a tool is
   * still running.
   */
  betweenRounds(): void {
    this.lastActivityAt = this.now();
    this.awaitingFirstEvent = this.toolsInFlight === 0;
  }

  /** Output from the model (a word, a thought, a tool call), or a tool starting or finishing. */
  activity(): void {
    this.lastActivityAt = this.now();
    this.awaitingFirstEvent = false;
  }

  /** A tool's execute has begun. Exempt tools pause the watchdog until they finish. */
  toolStarted(toolCallId: string, toolName: string): void {
    this.activity();
    this.toolsInFlight += 1;
    if (this.config.exemptTools.includes(toolName)) this.exemptInFlight.add(toolCallId);
  }

  toolFinished(toolCallId: string): void {
    this.activity();
    this.exemptInFlight.delete(toolCallId);
    this.toolsInFlight = Math.max(0, this.toolsInFlight - 1);
    // The last tool of a round is done: the next model round is requested
    // now, and the stream says nothing until the provider answers.
    if (this.toolsInFlight === 0) this.awaitingFirstEvent = true;
  }

  /** True once the watchdog has stopped the run. */
  hasFired(): boolean {
    return this.fired;
  }

  check(): void {
    if (this.fired || this.exemptInFlight.size > 0) return;
    const limit = this.awaitingFirstEvent
      ? (this.config.firstEventMs ?? this.config.idleMs)
      : this.config.idleMs;
    if (this.now() - this.lastActivityAt < limit) return;
    this.fired = true;
    this.stop();
    this.onIdle();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
