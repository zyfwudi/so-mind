/**
 * Query-side consistency voting.
 *
 * The per-hit confidence rerank (`confidence-rerank.ts`) demotes a memory from
 * its OWN signals — it can't see that two hits in the same top-k contradict
 * each other (P vs ¬P: "deployed" vs "rolled back"). This module folds that
 * *relational* signal in: it runs a pairwise verdict over the ranked hits and,
 * for each contradiction, demotes the LOWER-scoring side so the authoritative
 * claim (the one recency/frequency/confidence already ranked higher) wins and
 * the stale counter-claim sinks — without deleting anything.
 *
 * Authority-weighted, not majority-count: a hit is penalized by the hits that
 * (a) contradict it and (b) outrank it, weighted by how far above they sit.
 * This avoids a pile of stale near-duplicate copies out-voting a single fresh
 * fact — duplication is the confidence/forget layer's job, not this one.
 *
 * Pure function in the spirit of `adaptive-weight.ts` / `confidence-rerank.ts`:
 * same inputs → same factors, no learning, every demotion reported in `reason`.
 * It never imports `forget`; the caller injects the `verdict` (the kernel
 * default is `forget/heuristic-verdict.defaultVerdict`, wired in at `memory.ts`
 * where forget is already a dependency), keeping the hybrid layer decoupled.
 */

/** Verdict labels — mirrors forget's `VerdictLabel` without importing it, so
 *  the hybrid layer stays independent of the forget subsystem. */
export type VoteVerdictLabel = 'duplicate' | 'contradiction' | 'unrelated';

/** Pairwise verdict over two hit texts. Injected by the caller. */
export type VoteVerdict = (a: string, b: string) => VoteVerdictLabel;

/** One hit's ranking input. `hits` MUST arrive best-score-first. */
export interface VoteHit {
  id: string;
  text: string;
  score: number;
}

/** Explainable breakdown of a hit's consistency factor. */
export interface ConsistencyReason {
  /** ids of higher-ranked hits that contradict this one (drove the penalty). */
  contradictedByHigherRank: string[];
  /** Total penalty subtracted before flooring (0 when uncontradicted). */
  penalty: number;
  /** Final bounded multiplier in [floor, 1] applied to the score. */
  factor: number;
}

export interface ConsistencyVoteOptions {
  /**
   * Only vote within the top-N ranked hits. Pairwise verdict is O(N²); the
   * window bounds it and keeps voting focused on the results a caller will
   * actually read. Default 8.
   */
  topKWindow?: number;
  /**
   * Lowest factor a contradicted hit can be demoted to. Bounds the penalty so
   * a losing-but-relevant claim sinks without being annihilated. Default 0.3.
   */
  floor?: number;
  /**
   * Penalty contributed by a single higher-ranked contradictor, before the
   * authority weight. Multiple contradictors stack. Default 0.5.
   */
  penaltyPerContradiction?: number;
  /**
   * Minimum token (Jaccard) overlap two hits must share before a contradiction
   * verdict is trusted. The default `heuristicVerdict` is documented to never
   * return `unrelated` — it can't tell "different topic" from "same claim" — so
   * two unrelated hits that merely share an antonym token ("up"/"down") would
   * fire a false contradiction. The forget sweep avoids this by only verdicting
   * pairs already gated by vector similarity; recall has no embeddings, so we
   * gate on lexical overlap instead. Default 0.3 — calibrated on LoCoMo cat3
   * (below ~0.3, unrelated same-speaker turns sharing an antonym fire false
   * contradictions and cost recall; at ≥0.3 genuine P/¬P pairs, which share
   * most of their tokens, still vote). Set 0 to disable the gate.
   */
  minTopicalOverlap?: number;
}

const DEFAULTS: Required<ConsistencyVoteOptions> = {
  topKWindow: 8,
  floor: 0.3,
  penaltyPerContradiction: 0.5,
  minTopicalOverlap: 0.3,
};

export interface ConsistencyVoteResult {
  /** Final multiplier per hit id. */
  factors: Record<string, number>;
  /** Per-hit explainable breakdown, keyed by hit id. */
  reasons: Record<string, ConsistencyReason>;
}

/**
 * Compute per-hit consistency factors from pairwise contradictions.
 *
 *   for each hit i, for each higher-ranked hit j that contradicts i:
 *     penalty_i += penaltyPerContradiction × authorityWeight(j, i)
 *   factor_i = clamp(1 − penalty_i, floor, 1)
 *
 * `authorityWeight` rises with how far above hit j sits (its score relative to
 * i's), so a clearly-more-authoritative contradictor demotes harder than a
 * near-tie. Hits with no higher-ranked contradictor get factor 1 (no-op), so
 * a contradiction-free (or unpopulated) top-k is byte-for-byte unchanged.
 *
 * Only `label === 'contradiction'` pairs count — `duplicate` / `unrelated` are
 * ignored (dedup belongs to the confidence/forget layer). Empty-text hits are
 * skipped as neither source nor target of a vote.
 */
export function consistencyVote(
  hits: VoteHit[],
  verdict: VoteVerdict,
  opts: ConsistencyVoteOptions = {},
): ConsistencyVoteResult {
  // Per-field coalesce (not object spread) so a caller passing explicit
  // `undefined` keys — common when forwarding optional config — falls back to
  // the default rather than clobbering it with undefined.
  const o: Required<ConsistencyVoteOptions> = {
    topKWindow: opts.topKWindow ?? DEFAULTS.topKWindow,
    floor: opts.floor ?? DEFAULTS.floor,
    penaltyPerContradiction: opts.penaltyPerContradiction ?? DEFAULTS.penaltyPerContradiction,
    minTopicalOverlap: opts.minTopicalOverlap ?? DEFAULTS.minTopicalOverlap,
  };
  const factors: Record<string, number> = {};
  const reasons: Record<string, ConsistencyReason> = {};

  const window = hits.slice(0, o.topKWindow);
  // Initialize every hit (including those outside the window) to a neutral 1.
  for (const h of hits) {
    factors[h.id] = 1;
    reasons[h.id] = { contradictedByHigherRank: [], penalty: 0, factor: 1 };
  }

  // Pairwise over the window. `i < j` means i outranks j (hits are best-first),
  // so on a contradiction we penalize j (the lower-ranked side).
  for (let i = 0; i < window.length; i++) {
    const hi = window[i];
    if (!hi.text) continue;
    for (let j = i + 1; j < window.length; j++) {
      const hj = window[j];
      if (!hj.text) continue;
      // Topical gate: skip pairs that aren't about the same thing, so a shared
      // antonym token between unrelated hits can't fire a false contradiction.
      if (o.minTopicalOverlap > 0 && jaccardOverlap(hi.text, hj.text) < o.minTopicalOverlap) {
        continue;
      }
      if (verdict(hi.text, hj.text) !== 'contradiction') continue;
      const weight = authorityWeight(hi.score, hj.score);
      reasons[hj.id].contradictedByHigherRank.push(hi.id);
      reasons[hj.id].penalty += o.penaltyPerContradiction * weight;
    }
  }

  for (const h of window) {
    const r = reasons[h.id];
    if (r.penalty <= 0) continue; // uncontradicted → stays at neutral 1
    const factor = clampRange(1 - r.penalty, o.floor, 1);
    r.factor = factor;
    factors[h.id] = factor;
  }

  return { factors, reasons };
}

/**
 * How much authority a higher-ranked contradictor `hi` wields over `hj`.
 * Scaled by hi's score relative to hj so a decisive lead demotes harder than a
 * near-tie, and clamped to [1, 2] so a single contradictor alone can still
 * reach the floor (with the default penalty) but never over-drives it.
 */
function authorityWeight(hiScore: number, hjScore: number): number {
  const denom = Math.abs(hiScore) > 1e-9 ? Math.abs(hiScore) : 1;
  const ratio = (hiScore - hjScore) / denom; // 0 at tie, →1 as hj≪hi
  const w = 1 + clamp01(ratio);
  return w;
}

function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function clampRange(x: number, lo: number, hi: number): number {
  if (Number.isNaN(x)) return lo;
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Token Jaccard overlap — a cheap topical-similarity proxy used to gate the
 * contradiction verdict (recall has no embeddings). Tokens shorter than 3 chars
 * are dropped to skip function words, mirroring `forget/contradiction.ts`.
 */
function jaccardOverlap(a: string, b: string): number {
  const sa = tokenSet(a);
  const sb = tokenSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function tokenSet(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2),
  );
}
