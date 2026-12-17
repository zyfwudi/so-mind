import {
  type InjectStateStore,
  type InjectedSeen,
  RECALLED_KEY,
  shouldRecall,
} from './inject-state.js';
import { renderPullGuide } from './pull-guide.js';
import { buildTurnContent } from './turn-capture.js';

/**
 * Claude Code hook adapter — the agent-side IO shell that maps host hook
 * events to capture / consolidate / inject actions. The kernel has ZERO hook
 * dependency (§5 "明确不做"); this lives entirely in the agent protocol layer.
 *
 * Design constraints (§4.1):
 *   - fire-and-forget with a short timeout, so a slow store never blocks the
 *     host's tool loop;
 *   - a recursion guard, so capturing a memory triggered from inside an SDK
 *     subprocess can't re-enter and loop;
 *   - no host process required for the core logic — the pure mapping is
 *     unit-testable, the IO is a thin wrapper.
 */

export type HookEvent =
  | 'PostToolUse'
  | 'SessionEnd'
  | 'Stop'
  | 'PreCompact'
  | 'SessionStart'
  | 'UserPromptSubmit';

/** Normalized hook payload (host-shape-agnostic subset we consume). */
export interface HookPayload {
  event: HookEvent;
  sessionId?: string;
  /** Project the host is working in (see `resolveWorkspace`); tags what is captured and favours it in recall. */
  workspace?: string;
  /**
   * Root directory of that project, used only to read its `CLAUDE.md` / `AGENTS.md` at session
   * start. It is never stored: what is stored is the workspace key.
   */
  projectRoot?: string;
  /** Tool name for PostToolUse. */
  toolName?: string;
  /** Serializable tool input/output captured on PostToolUse. */
  toolIO?: { input?: unknown; output?: unknown };
  /**
   * The user's prompt (UserPromptSubmit) — used as the recall query so
   * injection is query-aware rather than a generic session dump.
   */
  query?: string;
  /**
   * The model's most recent output text, when the host can supply it (e.g. from
   * the transcript on UserPromptSubmit / PostToolUse). Scanned for
   * `<<expand:…>>` markers so progressive-disclosure requests the model emitted
   * last turn get their bodies injected this turn (P3). Absent → no expansion.
   */
  assistantText?: string;
  /** Stop: the assistant's final reply, handed over by the host (no transcript parsing needed). */
  lastAssistantMessage?: string;
  /** Path of the host's transcript (JSONL); read for the prompt and the tool calls of the turn. */
  transcriptPath?: string;
}

/**
 * The result of an inject action. `context` is the text to hand back to the
 * host for injection into the model's context (via
 * `hookSpecificOutput.additionalContext`). Empty/undefined means "nothing to
 * inject" and the caller should emit no output.
 */
export interface InjectResult {
  context?: string;
  /** Present when the caller passed `seen`: that map plus the memories injected this time. */
  seen?: InjectedSeen;
}

/** Actions the adapter drives. Implemented by the agent facade. */
export interface HookActions {
  /** Capture a tool interaction as a memory. Only used when per-turn capture is off. */
  capture(content: string, sessionId?: string, workspace?: string): Promise<unknown>;
  /**
   * Capture the turn that just finished (Stop): the person's prompt, the assistant's
   * reply and a one-line summary per tool call, as one `[user]/[assistant]/[tool]`
   * memory. Optional so a shell that only wants raw tool capture can omit it.
   */
  captureTurn?(payload: HookPayload): Promise<unknown>;
  /**
   * Store the project's instruction files if they changed (SessionStart, before injection).
   * Optional: a shell with no project root has nothing to read.
   */
  syncProjectDocs?(payload: HookPayload): Promise<unknown>;
  /** Distill a finished session (SessionEnd / Stop). Lightweight (L0→L1). */
  distill(sessionId: string): Promise<unknown>;
  /**
   * Background consolidation (SessionEnd / Stop, after distill): the heavy work
   * — persona evolution + contradiction sweep + reflection. Self-gated inside
   * the facade (interval + new-L1 threshold + single-flight lock), so calling it
   * every session end is cheap — a no-op until due. Runs after distill so this
   * session's fresh L1 counts toward the gate.
   */
  consolidate(): Promise<unknown>;
  /**
   * Assemble + return context for injection. Driven by SessionStart (session
   * warm-up), UserPromptSubmit (query-aware per-turn recall) and PreCompact
   * (re-inject working context). `payload.query` carries the user prompt when
   * present so recall can be query-aware.
   */
  inject(payload: HookPayload): Promise<InjectResult | undefined>;
}

export interface HookAdapterOptions {
  /** Per-event timeout in ms. Default 2000. */
  timeoutMs?: number;
  /** Called on error/timeout instead of throwing (fire-and-forget). */
  onError?: (event: HookEvent, err: unknown) => void;
}

/** Wrap a promise so it resolves (never rejects) within `ms`. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

/**
 * Render a PostToolUse payload to capture content. Pure — the extraction rule
 * lives here so it's testable without a host. Returns null when there's
 * nothing worth capturing (skips no-op tool calls).
 */
export function renderToolCapture(payload: HookPayload): string | null {
  if (payload.event !== 'PostToolUse') return null;
  const tool = payload.toolName ?? 'tool';
  const io = payload.toolIO ?? {};
  const parts: string[] = [`[${tool}]`];
  if (io.input !== undefined) parts.push(`input: ${safeStringify(io.input)}`);
  if (io.output !== undefined) parts.push(`output: ${safeStringify(io.output)}`);
  const content = parts.join('\n').trim();
  return content === `[${tool}]` ? null : content;
}

function safeStringify(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * Build a hook handler bound to the given actions. The returned function is
 * fire-and-forget for side-effecting events (capture/distill): it always
 * resolves (errors go to `onError`), never throws into the host. For inject
 * events it returns the assembled context (or undefined) so the caller can
 * hand it to the host — injection must be synchronous w.r.t. the hook's
 * stdout, so it is awaited within the timeout rather than fired-and-forgotten.
 * A module-level recursion guard drops re-entrant events (capture-triggering-
 * capture from an SDK subprocess).
 */
export function createClaudeCodeHookAdapter(actions: HookActions, opts: HookAdapterOptions = {}) {
  const timeoutMs = opts.timeoutMs ?? 2000;
  let inFlight = false;

  return async function handleHook(payload: HookPayload): Promise<InjectResult | undefined> {
    if (inFlight) return undefined; // recursion guard — drop re-entrant events.
    inFlight = true;
    try {
      switch (payload.event) {
        case 'PostToolUse': {
          // Per-turn capture folds tool calls into the turn written at Stop, so a tool
          // call is not stored on its own (one memory per tool call is not a conversation).
          if (actions.captureTurn) return undefined;
          const content = renderToolCapture(payload);
          if (content) await withTimeout(actions.capture(content, payload.sessionId, payload.workspace), timeoutMs);
          return undefined;
        }
        case 'SessionEnd':
        case 'Stop': {
          // Only Stop ends a turn. SessionEnd would re-read the same last turn and store it twice.
          if (payload.event === 'Stop' && actions.captureTurn) {
            await withTimeout(actions.captureTurn(payload), timeoutMs);
          }
          if (payload.sessionId) {
            await withTimeout(actions.distill(payload.sessionId), timeoutMs);
            // Consolidation is self-gated inside the facade (interval + new-L1
            // threshold + single-flight lock), so it's safe to attempt every
            // session end. Runs after distill so this session's fresh L1 counts.
            await withTimeout(actions.consolidate(), timeoutMs);
          }
          return undefined;
        }
        case 'SessionStart':
        case 'UserPromptSubmit':
        case 'PreCompact': {
          // Read the instruction files first so the panel has them from the first session on.
          // A slow or failing read must not hold up the injection that follows.
          if (payload.event === 'SessionStart' && actions.syncProjectDocs) {
            await withTimeout(actions.syncProjectDocs(payload), timeoutMs);
          }
          return await withTimeout(actions.inject(payload), timeoutMs);
        }
      }
    } catch (err) {
      opts.onError?.(payload.event, err);
    } finally {
      inFlight = false;
    }
    return undefined;
  };
}

/**
 * The minimal slice of `AgentMemory` the Claude Code shell drives. Kept
 * structural (not the class) so the adapter stays unit-testable with a stub and
 * doesn't hard-couple the pure hook module to the facade's full surface.
 */
export interface CaptureInjectDistill {
  capture(content: string, sessionId?: string, opts?: { workspace?: string }): Promise<unknown>;
  /** Append a finished turn to the session's one record (see `AgentMemory#appendToSession`). */
  appendToSession?(block: string, sessionId: string, opts?: { workspace?: string }): Promise<unknown>;
  distill(sessionId: string): Promise<unknown>;
  consolidate(opts?: { minIntervalMs?: number; minNewL1?: number }): Promise<unknown>;
  inject(opts: {
    query?: string;
    tokenBudget: number;
    sessionId?: string;
    workspace?: string;
    enable?: Partial<Record<string, boolean>>;
    seen?: InjectedSeen;
    expandHint?: (id: string) => string;
  }): Promise<InjectResult>;
  /**
   * Resolve `<<expand:…>>` markers in a block of model output into an injection
   * string (P3 progressive disclosure). Undefined when nothing resolved. The
   * facade owns parse → expandReference → render; the shell just forwards the
   * previous turn's text.
   */
  expandFromText(text: string): Promise<string | undefined>;
  /** Store a project's instruction files that changed since they were last read. */
  syncProjectDocsFrom?(workspace: string, root: string): Promise<unknown>;
}

export interface ClaudeCodeActionsOptions {
  /** Token budget handed to `inject` per event. Default 2000. */
  tokenBudget?: number;
  /**
   * Gate retrieval streams for injection (forwarded to `inject`). Not needed
   * for the vectorless lane — with no embedder the kernel drops the vector arm
   * itself. Use this to silence an arm that *is* available.
   */
  enable?: Partial<Record<string, boolean>>;
  /**
   * Consolidation gate overrides (forwarded to `consolidate`): min interval
   * between runs and min new-L1 threshold. Omitted → the facade's defaults (24h
   * / 5 facts).
   */
  consolidate?: { minIntervalMs?: number; minNewL1?: number };
  /** Store whole conversation turns (default) instead of one memory per tool call. */
  captureTurns?: boolean;
  /**
   * Per-session record of what was already injected. With it, a memory is injected once per
   * session (until its content changes) and a prompt with no topic ("好的", "/clear") skips
   * recall. Without it every event injects in full, as before.
   */
  injectState?: InjectStateStore;
  /**
   * When prompts trigger a query-driven recall. `first` (default; needs `injectState` to remember
   * it): once per session, on the first prompt that has a topic. After that the model pulls memory
   * itself (see `pull`). `every`: each prompt, as before.
   */
  recall?: 'first' | 'every';
  /**
   * How the model pulls memory itself: `cli` is the command prefix that runs `recall <query>` and
   * `get <id>`. When set, SessionStart / PreCompact append a short guide naming the moments to
   * look memory up, and index lines point at `get` instead of an `<<expand:…>>` marker.
   */
  pull?: { cli: string };
}

/**
 * Wire an `AgentMemory` (or any `CaptureInjectDistill`) into the
 * `HookActions` the adapter drives. This is the shell装配 point (§Step 4): the
 * facade owns the actual capture/distill/consolidate/inject logic; this just
 * maps hook payloads to method calls. The chat LLM seam (fact extraction /
 * persona / reflection) is injected into the `AgentMemory` at construction, not
 * here — absent → distill/consolidate degrade to the zero-LLM deterministic
 * path (see `AgentMemory#distill` / `#consolidate`).
 */
export function createClaudeCodeActions(
  agent: CaptureInjectDistill,
  opts: ClaudeCodeActionsOptions = {},
): HookActions {
  const tokenBudget = opts.tokenBudget ?? 2000;
  return {
    capture: (content, sessionId, workspace) =>
      workspace ? agent.capture(content, sessionId, { workspace }) : agent.capture(content, sessionId),
    // Whole turns by default: one memory per prompt/reply, not one per tool call. Pass
    // `captureTurns: false` to keep the old per-tool-call capture.
    ...(opts.captureTurns === false
      ? {}
      : {
          captureTurn: async (payload: HookPayload) => {
            const content = await buildTurnContent(payload);
            if (!content) return;
            // One growing record per session when the facade can; a bare `capture` otherwise.
            // Only name a workspace when there is one, so a shell without it calls exactly as before.
            const scope = payload.workspace ? [{ workspace: payload.workspace }] : [];
            if (payload.sessionId && agent.appendToSession) {
              await agent.appendToSession(content, payload.sessionId, ...scope);
            } else {
              await agent.capture(content, payload.sessionId, ...scope);
            }
          },
        }),
    ...(agent.syncProjectDocsFrom
      ? {
          syncProjectDocs: async (payload: HookPayload) => {
            if (payload.workspace && payload.projectRoot) {
              await agent.syncProjectDocsFrom?.(payload.workspace, payload.projectRoot);
            }
          },
        }
      : {}),
    distill: (sessionId) => agent.distill(sessionId),
    consolidate: () => agent.consolidate(opts.consolidate ?? {}),
    inject: async (payload) => {
      const state = payload.sessionId ? opts.injectState : undefined;
      const sessionId = payload.sessionId;
      // SessionStart (startup / resume / clear / compact) and PreCompact leave the model without
      // what was injected before, so they start the record over. Only a prompt turn dedups.
      const resets = payload.event !== 'UserPromptSubmit';
      const prior = state && sessionId && !resets ? await state.load(sessionId) : undefined;
      const firstOnly = (opts.recall ?? 'first') === 'first';
      const pull = opts.pull;

      // Progressive disclosure (P3): fold in any bodies the model asked to expand last turn
      // (`<<expand:…>>` in `assistantText`). Best-effort — absent text or no marker → unchanged.
      const withExpansion = async (result: InjectResult): Promise<InjectResult> => {
        if (payload.assistantText) {
          const expanded = await agent.expandFromText(payload.assistantText);
          if (expanded) {
            result.context = result.context ? `${result.context}\n\n${expanded}` : expanded;
          }
        }
        return result;
      };

      let query = payload.query;
      if (prior) {
        // One query-driven recall per session; after that the model pulls what it needs.
        if (firstOnly && prior[RECALLED_KEY] !== undefined) return withExpansion({});
        if (!shouldRecall(query)) {
          // Nothing to look up. Still warm the session once if SessionStart never injected.
          if (Object.keys(prior).length > 0) return withExpansion({});
          query = undefined;
        }
      }

      const result = await agent.inject({
        ...(query ? { query } : {}),
        tokenBudget,
        ...(sessionId ? { sessionId } : {}),
        ...(payload.workspace ? { workspace: payload.workspace } : {}),
        ...(opts.enable ? { enable: opts.enable } : {}),
        ...(state ? { seen: prior ?? {} } : {}),
        // The hook never sees the model's output, so an `<<expand:…>>` marker would go unread.
        ...(pull ? { expandHint: (id: string) => `（正文：${pull.cli} get ${id}）` } : {}),
      });
      if (state && sessionId && result.seen) {
        const next = { ...result.seen };
        delete next[RECALLED_KEY];
        // Last, so the per-session cap on the record never evicts it.
        if (prior && query) next[RECALLED_KEY] = '1';
        // Best-effort: losing the record only means a repeated injection next turn.
        await state.save(sessionId, next).catch(() => undefined);
      }
      delete result.seen;
      // Only when the model has just lost its context: the guide is as stable as the persona.
      if (resets && pull) {
        const guide = renderPullGuide(pull.cli);
        result.context = result.context ? `${result.context}\n\n${guide}` : guide;
      }
      return withExpansion(result);
    },
  };
}
