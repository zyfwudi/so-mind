/**
 * Session idle-distiller — the proxy's shell-side answer to "when is an HTTP
 * session done?". The Claude Code hook gets an explicit `SessionEnd`/`Stop`
 * event to drive `distill → promote`; a stateless HTTP proxy has none. But the
 * proxy is a LONG-LIVED process (the hook is a fresh subprocess per event), so
 * it can hold an in-memory per-session activity clock and treat "idle beyond a
 * TTL" as the session-end analog.
 *
 * This is pure transport concern: the distill/consolidate LOGIC lives in the
 * agent facade (§铁律 — nothing memory-algorithmic in the shell). We only decide
 * the timing and call `distill(sessionId)` then `consolidate()`, in that order —
 * matching the hook so this session's fresh L1 counts toward the consolidate
 * gate. `consolidate` is self-gated (interval + threshold + single-flight lock)
 * inside the facade, so calling it after every idle session is a cheap no-op
 * until it's actually due.
 */

/** The minimal facade slice the distiller drives (stubbable in tests). */
export interface DistillActions {
  /** Distill a session's L0 buffer into structured L1 facts. Lightweight. */
  distill(sessionId: string): Promise<unknown>;
  /** Self-gated background consolidation (persona + sweep + reflection). */
  consolidate(): Promise<unknown>;
}

export interface SessionDistillerOptions {
  /** Idle time (ms) after which a session is considered ended and distilled. */
  idleMs: number;
  /** Log sink for errors (fire-and-forget — errors never bubble). */
  log?: (msg: string) => void;
  /** Clock injection for tests. Default `Date.now`. */
  now?: () => number;
}

/**
 * Tracks per-session last-activity and distills sessions gone idle. Not started
 * until `start()`; `stop()` + `flushAll()` on shutdown so in-flight sessions
 * aren't lost.
 */
export class SessionDistiller {
  private readonly lastActivity = new Map<string, number>();
  private readonly actions: DistillActions;
  private readonly idleMs: number;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(actions: DistillActions, opts: SessionDistillerOptions) {
    this.actions = actions;
    this.idleMs = opts.idleMs;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
  }

  /** Record activity on a session. Call once per captured turn (with a sessionId). */
  touch(sessionId: string): void {
    this.lastActivity.set(sessionId, this.now());
  }

  /**
   * Begin periodic idle sweeps. The interval is derived, not configurable —
   * frequent enough to notice idleness promptly, capped at 1 min so a long TTL
   * doesn't leave sessions unswept for ages. `unref()` so this timer never
   * keeps the process alive on its own: the server socket owns the event loop.
   */
  start(): void {
    if (this.timer) return;
    const sweepIntervalMs = Math.min(Math.max(this.idleMs, 1000), 60_000);
    this.timer = setInterval(() => void this.sweep(), sweepIntervalMs);
    this.timer.unref?.();
  }

  /** Stop periodic sweeps (does not flush — call `flushAll` for that). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Distill every session idle at/beyond the TTL, then drop it from tracking. */
  private async sweep(): Promise<void> {
    const cutoff = this.now() - this.idleMs;
    const due: string[] = [];
    for (const [sessionId, ts] of this.lastActivity) {
      if (ts <= cutoff) due.push(sessionId);
    }
    for (const sessionId of due) {
      // Remove BEFORE awaiting so a slow distill can't be double-scheduled by
      // the next sweep tick; a fresh `touch` re-adds it if the session revives.
      this.lastActivity.delete(sessionId);
      await this.distillOne(sessionId);
    }
  }

  /** Distill all tracked sessions and clear the map. Used on shutdown. */
  async flushAll(): Promise<void> {
    const sessions = [...this.lastActivity.keys()];
    this.lastActivity.clear();
    for (const sessionId of sessions) await this.distillOne(sessionId);
  }

  /**
   * Distill one session then attempt consolidation. Best-effort: `distill` may
   * yield no L1 when the session has no fresh L0 to fold (e.g. already
   * distilled) — that's logged, not propagated. `consolidate` is self-gated, so
   * it's called unconditionally after distill and no-ops when not due.
   */
  private async distillOne(sessionId: string): Promise<void> {
    try {
      await this.actions.distill(sessionId);
    } catch (err) {
      this.log(`distill failed for session ${sessionId}: ${errMsg(err)}`);
      return;
    }
    try {
      await this.actions.consolidate();
    } catch (err) {
      this.log(`consolidate failed after session ${sessionId}: ${errMsg(err)}`);
    }
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
