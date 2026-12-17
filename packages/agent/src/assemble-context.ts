import { approxTokenLength } from '@so-memory/mem';
import type { UnifiedMemory } from './unified.js';

/**
 * Metadata key marking a memory as pinned — always placed in the core region,
 * ahead of scored candidates. An agent-level convention (the kernel has no
 * opinion on pinning), mirroring how agentId/sessionId live in metadata.
 */
export const PINNED_METADATA_KEY = 'pinned' as const;

/**
 * Metadata key holding a pre-stored abstract (an L1 summary, a code symbol
 * line). When present, the reference form reuses it verbatim — never generated,
 * so degrade stays zero-LLM.
 */
export const SUMMARY_METADATA_KEY = 'summary' as const;

/**
 * Deterministic reference form for a memory whose full body overflowed the
 * budget (symbolic offload §3.2). Reuses a stored `summary` when present, else
 * falls back to a `{id · first sentence}` stub drawn from the body itself. The
 * `[ref:id]` prefix keeps it reversible — the id drills back to the original
 * via `sourceIds`. Never synthesizes text, so it adds no LLM dependency.
 */
export function renderReference(u: UnifiedMemory<Record<string, unknown>>): string {
  const summary = u.metadata?.[SUMMARY_METADATA_KEY];
  if (typeof summary === 'string' && summary.length > 0) return `[ref:${u.id}] ${summary}`;
  const firstSentence = u.content.split(/(?<=[.。!?！？])\s/)[0] ?? u.content;
  const stub = firstSentence.length > 160 ? `${firstSentence.slice(0, 157)}…` : firstSentence;
  return `[ref:${u.id}] ${stub}`;
}

export type AssembleReason = 'pinned' | 'relevance' | 'recency' | 'lesson' | 'code' | 'diff';

/** Why an item is in the packed context, or why it was degraded / dropped. */
export interface AssembleReasonEntry {
  id: string;
  reason: AssembleReason;
  tokens: number;
  /**
   * Packing outcome:
   *   - `'full'` (default): packed with its whole body.
   *   - `'reference'`: body didn't fit; packed as a reference form instead
   *     (deterministic, zero-LLM — see `renderReference`). `tokens` is the
   *     reference cost; `fullTokens` records what the body would have cost.
   *   - `'dropped'`: even the reference didn't fit; nothing was packed.
   */
  outcome?: 'full' | 'reference' | 'dropped';
  /** For `'reference'` / `'dropped'`: token cost of the full body. */
  fullTokens?: number;
}

export interface AssembleContextOptions {
  /** With a query → relevance recall; without → pure "recent + high-score" cold start. */
  query?: string;
  /** Hard token budget. Greedy packing; overflow degrades to a reference, then drops. */
  tokenBudget: number;
  /** Core region share of the budget. Default 0.3. */
  coreRatio?: number;
  /**
   * When an item's full body overflows the budget, pack a deterministic
   * reference form instead of dropping it (symbolic offload §3.2). Default
   * true. The reference is zero-LLM: a stored summary (metadata `summary`) when
   * present, else a `{id · first sentence}` stub — always shorter than the body
   * it stands in for, and reversible via `sourceIds` drill-down.
   */
  degradeOnOverflow?: boolean;
  /**
   * Drop a candidate before packing (e.g. already injected earlier in this session). Applied to
   * the pool, so a skipped item costs no budget and leaves room for the next one.
   */
  skip?: (u: UnifiedMemory<Record<string, unknown>>) => boolean;
  /**
   * Pack only the items injected whole (persona, profile, current project), ignoring `query`.
   * For a turn with nothing to look up that must still carry the same stable block as every other
   * turn, so a shell that puts it in a cached prefix does not change the prefix.
   */
  wholeOnly?: boolean;
}

export interface AssembledContext<M extends Record<string, unknown> = Record<string, unknown>> {
  items: UnifiedMemory<M>[];
  usedTokens: number;
  /** True when at least one item couldn't be packed even as a reference. */
  truncated: boolean;
  /** Explainable: why each item was included / degraded / dropped + token cost. */
  reasons: AssembleReasonEntry[];
}

/**
 * Extra high-value entries the caller (step 9 graph orchestration) can inject
 * without changing this signature: a differential-state narrative. Optional;
 * absent → skipped.
 */
export interface AssembleExtras {
  /** "Since you were last here, these project facts changed" — one blob. */
  diffNarrative?: { id: string; content: string };
}

export interface AssembleContextDeps<M extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * Relevance-recall candidates (already scope-filtered + hydrated). Called
   * with the query when one is given.
   */
  recallUnified: (query: string) => Promise<UnifiedMemory<M>[]>;
  /**
   * Cold-start candidates when no query: recent + high-score, hydrated. Should
   * return the archival-eligible pool (`isLatest` L1/L2).
   */
  recentUnified: () => Promise<UnifiedMemory<M>[]>;
  /** The whole-injected items, already marked pinned. Used when `wholeOnly` is set. */
  wholeUnified?: () => Promise<UnifiedMemory<M>[]>;
  /** Optional injected extras (diff). */
  extras?: AssembleExtras;
}

/**
 * Metadata key marking a cold-start index entry (an L2 or knowledge document shown as title +
 * summary + id). It is the same for every turn of a session, unlike an L2 a query happened to
 * find, so it may sit in the stable prefix.
 */
export const INDEX_ENTRY_METADATA_KEY = 'indexEntry' as const;

function isPinned(u: UnifiedMemory<Record<string, unknown>>): boolean {
  return u.metadata?.[PINNED_METADATA_KEY] === true;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Core-region score for unpinned candidates: `importance·0.5 + recency·0.3 +
 * accessFreq·0.2`, all drawn from the already-aggregated `UnifiedMemory.stats`
 * (§4.4). No new signals, no IO.
 */
function coreScore(u: UnifiedMemory<Record<string, unknown>>, now: number): number {
  const s = u.stats ?? {};
  const importance = s.salience ?? 0;
  const lastAccess = s.lastAccessedAt ?? s.createdAt ?? now;
  const recencyDays = Math.max(0, (now - lastAccess) / MS_PER_DAY);
  const recency = 1 / (1 + recencyDays * 0.1);
  const accessFreq = Math.min(1, Math.log2((s.accessCount ?? 0) + 1) / 10);
  return importance * 0.5 + recency * 0.3 + accessFreq * 0.2;
}

/**
 * Assemble a token-budgeted working context. Pure orchestration + token
 * estimation over already-aggregated data (UnifiedMemory + stats + retention +
 * lessons); no kernel algorithm is reimplemented. Greedy packing: pinned first
 * (core), then scored core, then archival by retention, then
 * injected extras — stopping when the budget is exhausted (`truncated`).
 */
export async function assembleContext<M extends Record<string, unknown> = Record<string, unknown>>(
  deps: AssembleContextDeps<M>,
  opts: AssembleContextOptions,
): Promise<AssembledContext<M>> {
  const now = Date.now();
  const coreRatio = opts.coreRatio ?? 0.3;
  const coreBudget = Math.floor(opts.tokenBudget * coreRatio);

  const items: UnifiedMemory<M>[] = [];
  const reasons: AssembleReasonEntry[] = [];
  let usedTokens = 0;
  let truncated = false;
  const seen = new Set<string>();
  const degradeOnOverflow = opts.degradeOnOverflow ?? true;

  // Greedy add helper. When the full body overflows `cap`, try packing a
  // deterministic reference form instead of dropping the item (symbolic offload
  // §3.2); only when even that doesn't fit is it truly dropped. Returns false
  // only on a real drop (so callers still stop scanning a region when full).
  const tryAdd = (u: UnifiedMemory<M>, reason: AssembleReason, cap: number): boolean => {
    if (seen.has(u.id)) return true;
    const fullTokens = approxTokenLength(u.content);

    if (usedTokens + fullTokens <= cap) {
      items.push(u);
      reasons.push({ id: u.id, reason, tokens: fullTokens, outcome: 'full' });
      usedTokens += fullTokens;
      seen.add(u.id);
      return true;
    }

    if (degradeOnOverflow) {
      const refContent = renderReference(u as UnifiedMemory<Record<string, unknown>>);
      const refTokens = approxTokenLength(refContent);
      // Only degrade when the reference is both cheaper than the body and fits —
      // an already-tiny note gains nothing from a `[ref:id]` wrapper.
      if (refTokens < fullTokens && usedTokens + refTokens <= cap) {
        items.push({
          ...u,
          content: refContent,
          degraded: true,
          ref: { fullTokens, sourceIds: u.sourceIds },
        });
        reasons.push({ id: u.id, reason, tokens: refTokens, outcome: 'reference', fullTokens });
        usedTokens += refTokens;
        seen.add(u.id);
        return true;
      }
    }

    // Didn't fit even as a reference.
    truncated = true;
    reasons.push({ id: u.id, reason, tokens: 0, outcome: 'dropped', fullTokens });
    return false;
  };

  // Candidate pool: relevance recall when a query is given, else cold start.
  const candidates =
    opts.wholeOnly && deps.wholeUnified
      ? await deps.wholeUnified()
      : opts.query
        ? await deps.recallUnified(opts.query)
        : await deps.recentUnified();
  const pool = opts.skip
    ? candidates.filter((u) => !opts.skip?.(u as UnifiedMemory<Record<string, unknown>>))
    : candidates;

  // --- Core region --------------------------------------------------------
  // Pinned first (always in core), then the highest-scoring unpinned.
  const pinned = pool.filter((u) => isPinned(u as UnifiedMemory<Record<string, unknown>>));
  const unpinned = pool.filter((u) => !isPinned(u as UnifiedMemory<Record<string, unknown>>));

  for (const u of pinned) {
    // Pinned is guaranteed core placement — charge against the full budget so a
    // small core cap can't evict a pin.
    if (!tryAdd(u, 'pinned', opts.tokenBudget)) break;
  }

  const scoredCore = [...unpinned]
    .map((u) => ({ u, score: coreScore(u as UnifiedMemory<Record<string, unknown>>, now) }))
    .sort((a, b) => b.score - a.score);
  for (const { u } of scoredCore) {
    if (usedTokens >= coreBudget) break;
    const reason: AssembleReason = opts.query ? 'relevance' : 'recency';
    if (!tryAdd(u, reason, coreBudget)) break;
  }

  // --- Archival region (remaining budget) ---------------------------------
  // isLatest L1/L2 by retention score. Fall back to core score when a
  // candidate has no retention row yet.
  const archival = unpinned
    .filter((u) => !seen.has(u.id))
    .filter((u) => u.layer === 'L1' || u.layer === 'L2')
    .sort((a, b) => (b.retention?.score ?? 0) - (a.retention?.score ?? 0));
  for (const u of archival) {
    if (!tryAdd(u, opts.query ? 'relevance' : 'recency', opts.tokenBudget)) break;
  }

  // --- Injected extras (diff) ---------------------------------------------
  if (deps.extras?.diffNarrative) {
    const d = deps.extras.diffNarrative;
    tryAdd({ id: d.id, content: d.content, metadata: {} as M, layer: 'L1', track: 'episodic', sourceIds: [] }, 'diff', opts.tokenBudget);
  }

  return { items, usedTokens, truncated, reasons };
}
