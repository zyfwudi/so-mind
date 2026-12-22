/**
 * Hard-forget scheduler — the proxy's answer to "who runs the batch pass?".
 *
 * Soft forget already happens at read time inside the ranker, so recall decays
 * on its own. The HARD pass (`AgentMemory.runMaintenance`: retention tiers →
 * sweep → graph decay → capacity/stale eviction) is batch-only by design —
 * recall deliberately never triggers it. That leaves it needing a scheduler,
 * and the long-lived proxy is the only shell that can hold one (the Claude Code
 * hook is a fresh subprocess per event).
 *
 * Pure transport concern, same contract as `SessionDistiller`: all the forget
 * LOGIC lives in the agent facade and the kernel. We only decide the timing.
 */

/** The minimal facade slice the scheduler drives (stubbable in tests). */
export interface MaintenanceActions {
  /** Run the hard-forget pass. Self-contained; each step audited internally. */
  runMaintenance(opts?: { now?: number }): Promise<MaintenanceOutcome | undefined | void>;
}

/** The slice of the facade's report the scheduler reads (structural, stubbable). */
export interface MaintenanceOutcome {
  sweep?: {
    aborted?: { reason: string; wouldDrop: number; evaluated: number };
  };
}

export interface MaintenanceSchedulerOptions {
  /** Interval (ms) between passes. */
  intervalMs: number;
  /** Log sink for errors (fire-and-forget — errors never bubble). */
  log?: (msg: string) => void;
  /** Clock injection for tests. Default `Date.now`. */
  now?: () => number;
}

/**
 * Runs the hard-forget pass on a fixed interval. Not started until `start()`.
 * Single-flight: a pass that outlives its interval is not re-entered, so a slow
 * sweep over a large ledger can't pile up overlapping passes.
 */
export class MaintenanceScheduler {
  private readonly actions: MaintenanceActions;
  private readonly intervalMs: number;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(actions: MaintenanceActions, opts: MaintenanceSchedulerOptions) {
    this.actions = actions;
    this.intervalMs = opts.intervalMs;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
  }

  /**
   * Begin periodic passes. `unref()` so this timer never keeps the process
   * alive on its own: the server socket owns the event loop.
   */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref?.();
  }

  /** Stop periodic passes. Does not wait for an in-flight pass. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Run one pass now. Skipped when a previous pass is still in flight. Errors
   * are logged, never propagated — a failed maintenance pass must not take the
   * proxy down, and the next tick retries.
   */
  async runOnce(): Promise<void> {
    if (this.running) {
      this.log('maintenance skipped: previous pass still running');
      return;
    }
    this.running = true;
    try {
      const report = await this.actions.runMaintenance({ now: this.now() });
      // The sweep safety valve deletes nothing when tripped; without this line a
      // mis-tuned threshold would turn scheduled forgetting into a silent no-op.
      const aborted = report?.sweep?.aborted;
      if (aborted) {
        this.log(
          `maintenance sweep aborted (${aborted.reason}): would drop ${aborted.wouldDrop}/${aborted.evaluated}, nothing deleted`,
        );
      }
    } catch (err) {
      this.log(`maintenance failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = false;
    }
  }
}
