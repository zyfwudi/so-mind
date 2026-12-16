/**
 * Confidence-aware post-fusion reranking.
 *
 * RRF (`hybrid/fusion.ts`) fuses purely by rank and deliberately discards each
 * hit's own score, so a stale / superseded / low-strength memory that happens
 * to rank high still lands in the top-k. This module folds the *storage-side*
 * confidence signals a memory already carries (decayed strength, importance,
 * an interference "supersededBy" mark, recency) back into ranking — as a
 * bounded, explainable *down-weight* applied AFTER fusion.
 *
 * It is a pure function in the spirit of `adaptive-weight.ts`: same inputs
 * always yield the same factor, no learning, and every multiplier is reported
 * in `reason` so a caller can answer "why did this hit get demoted?".
 *
 * Deliberately decoupled from `forget/`: this module never imports
 * ForgettableMemory. It consumes an already-extracted `ConfidenceSignal`, so
 * the rag layer stays independent of the forget subsystem's internal shape.
 */

/** Per-hit confidence inputs. Every field optional — a hit with none is a
 *  no-op (factor 1), so recall for callers that don't populate any signal is
 *  byte-for-byte unchanged. */
export interface ConfidenceSignal {
  /** Decayed retention strength in [0, 1]. Already reflects time decay. */
  strength?: number;
  /** Application importance in [0, 1] (pins, salience, lesson priors). */
  importance?: number;
  /** Days since last access. Large ⇒ stale ⇒ mild extra demotion. */
  recencyDays?: number;
  /** True when a newer memory superseded this one (interference/contradiction). */
  superseded?: boolean;
  /** Every graph edge this memory backs was ended, contested or opposed by a conflict. */
  graphConflict?: GraphConflictSignal;
}

/**
 * Why the graph no longer stands behind a memory. Mirrors the graph's
 * `EdgeConflictMark` without importing it, keeping this layer graph-agnostic.
 */
export interface GraphConflictSignal {
  /** Conflict kinds across the memory's edges, e.g. `['superseded']`. */
  kinds: string[];
  /** Rules that fired, e.g. `exclusive:works_at`. */
  rules: string[];
  /** The memory's edges that were demoted. */
  edgeIds: string[];
  /** Edges on the winning side of each conflict. */
  counterpartIds: string[];
}

/** Explainable breakdown of a hit's confidence factor. */
export interface ConfidenceReason {
  /** strength signal used (undefined ⇒ absent, contributed neutrally). */
  strength?: number;
  /** importance signal used. */
  importance?: number;
  /** recencyDays signal used. */
  recencyDays?: number;
  /** whether the supersededPenalty was applied. */
  superseded: boolean;
  /** Present when the graphConflictPenalty was applied. */
  graphConflict?: GraphConflictSignal;
  /** Final bounded multiplier in [floor, 1] applied to the fused score. */
  factor: number;
}

export interface ConfidenceRerankOptions {
  /**
   * Lowest factor a hit can be demoted to. Bounds the penalty so a low-strength
   * but still-relevant hit is pushed down, never annihilated. Default 0.3.
   */
  floor?: number;
  /**
   * Multiplier applied when `superseded` is true — a newer memory replaced this
   * one, so it should sink hard but stay retrievable. Default 0.5.
   */
  supersededPenalty?: number;
  /**
   * Multiplier applied when `graphConflict` is set — the graph says this
   * memory's facts were replaced or disputed. Default 0.6.
   */
  graphConflictPenalty?: number;
  /**
   * Recency half-life in days: at this age the recency term halves. Larger =
   * more tolerant of old memories. Default 30.
   */
  recencyHalfLifeDays?: number;
}

const DEFAULTS: Required<ConfidenceRerankOptions> = {
  floor: 0.3,
  supersededPenalty: 0.5,
  graphConflictPenalty: 0.6,
  recencyHalfLifeDays: 30,
};

/**
 * Fold confidence signals into a single bounded multiplier.
 *
 *   base = mean(present of {strength, importance, recencyTerm})   // 1 if none
 *   factor = clamp(base × (superseded ? supersededPenalty : 1)
 *                       × (graphConflict ? graphConflictPenalty : 1), floor, 1)
 *
 * Only signals that are actually present contribute — an absent field never
 * drags the factor down (that's what "no-op when nothing is populated" needs).
 * `recencyTerm = 0.5^(recencyDays / halfLife)`, so a fresh hit ≈ 1 and a very
 * old one decays toward 0 but is floored with the rest.
 */
export function confidenceFactor(
  sig: ConfidenceSignal | undefined,
  opts: ConfidenceRerankOptions = {},
): { factor: number; reason: ConfidenceReason } {
  // Per-field coalesce (not object spread) so a caller passing explicit
  // `undefined` keys falls back to the default rather than clobbering it.
  const o: Required<ConfidenceRerankOptions> = {
    floor: opts.floor ?? DEFAULTS.floor,
    supersededPenalty: opts.supersededPenalty ?? DEFAULTS.supersededPenalty,
    graphConflictPenalty: opts.graphConflictPenalty ?? DEFAULTS.graphConflictPenalty,
    recencyHalfLifeDays: opts.recencyHalfLifeDays ?? DEFAULTS.recencyHalfLifeDays,
  };
  const superseded = sig?.superseded === true;
  const graphConflict = sig?.graphConflict;

  const terms: number[] = [];
  if (sig?.strength !== undefined) terms.push(clamp01(sig.strength));
  if (sig?.importance !== undefined) terms.push(clamp01(sig.importance));
  let recencyTerm: number | undefined;
  if (sig?.recencyDays !== undefined) {
    recencyTerm = 0.5 ** (Math.max(0, sig.recencyDays) / o.recencyHalfLifeDays);
    terms.push(recencyTerm);
  }

  // No signals present → neutral base. Averaging present signals keeps the
  // factor in [0,1] regardless of how many arrived.
  const base = terms.length > 0 ? terms.reduce((a, b) => a + b, 0) / terms.length : 1;
  const raw =
    base * (superseded ? o.supersededPenalty : 1) * (graphConflict ? o.graphConflictPenalty : 1);
  // A hit with zero populated signals must be an exact no-op — don't let the
  // floor lift a neutral 1 or clamp touch it.
  const factor =
    terms.length === 0 && !superseded && !graphConflict ? 1 : clampRange(raw, o.floor, 1);

  return {
    factor,
    reason: {
      strength: sig?.strength,
      importance: sig?.importance,
      recencyDays: sig?.recencyDays,
      superseded,
      ...(graphConflict ? { graphConflict } : {}),
      factor,
    },
  };
}

function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function clampRange(x: number, lo: number, hi: number): number {
  if (Number.isNaN(x)) return lo;
  return x < lo ? lo : x > hi ? hi : x;
}
