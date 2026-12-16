import type { ForgettableMemory } from './types';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface RetentionWeights {
  strength: number;
  recency: number;
  access: number;
  importance: number;
}

export const DEFAULT_WEIGHTS: RetentionWeights = {
  strength: 0.4,
  recency: 0.25,
  access: 0.15,
  importance: 0.2,
};

/**
 * Per-signal breakdown of a retention score. Each field is the *weighted*
 * contribution (weight × raw signal), so they sum exactly to `total`. Surfaced
 * so a sweep can answer "why did this memory lose" — which signal dominated,
 * not just the final number. See `SweepResult.explain`.
 */
export interface RetentionBreakdown {
  total: number;
  strength: number;
  recency: number;
  access: number;
  importance: number;
}

// Weighted per-signal contributions. The single source of truth for the
// retention score — `retentionScore` returns `.total` from this, so the number
// and its explanation can never drift apart.
export function retentionScoreBreakdown<T extends ForgettableMemory>(
  m: T,
  weights: RetentionWeights = DEFAULT_WEIGHTS,
  now = Date.now(),
): RetentionBreakdown {
  const lastAccess = new Date(m.lastAccessedAt || m.updatedAt).getTime();
  const recencyDays = (now - lastAccess) / MS_PER_DAY;
  const recencyScore = 1 / (1 + recencyDays * 0.1);
  const accessScore = Math.min(1, Math.log2(m.accessCount + 1) / 10);
  const strength = weights.strength * m.strength;
  const recency = weights.recency * recencyScore;
  const access = weights.access * accessScore;
  const importance = weights.importance * m.importance;
  return {
    total: strength + recency + access + importance,
    strength,
    recency,
    access,
    importance,
  };
}

// Combined retention score. Used by the sweep to break ties when two
// memories are flagged as duplicates — the lower score loses.
export function retentionScore<T extends ForgettableMemory>(
  m: T,
  weights: RetentionWeights = DEFAULT_WEIGHTS,
  now = Date.now(),
): number {
  return retentionScoreBreakdown(m, weights, now).total;
}

// Retention tier — coarse buckets over the continuous score so callers
// (dashboards, eviction) can reason about "how retained" without picking
// arbitrary cutoffs each time. Follows the usual hot/warm/cold split,
// plus an explicit `evictable` floor for the eviction path.
export type RetentionTier = 'hot' | 'warm' | 'cold' | 'evictable';

export interface TierThresholds {
  hot: number;
  warm: number;
  cold: number;
}

// Score is a weighted average of 0..1 signals, so it lives in [0,1].
// Defaults chosen to match the score's natural spread rather than
// a decay-only scale.
export const DEFAULT_TIER_THRESHOLDS: TierThresholds = {
  hot: 0.6,
  warm: 0.4,
  cold: 0.2,
};

export function classifyTier(
  score: number,
  thresholds: TierThresholds = DEFAULT_TIER_THRESHOLDS,
): RetentionTier {
  if (score >= thresholds.hot) return 'hot';
  if (score >= thresholds.warm) return 'warm';
  if (score >= thresholds.cold) return 'cold';
  return 'evictable';
}

export interface ScoredMemory {
  id: string;
  score: number;
  tier: RetentionTier;
}

export interface TierBreakdown {
  hot: number;
  warm: number;
  cold: number;
  evictable: number;
}

export interface ScoreAllResult {
  scored: ScoredMemory[];
  breakdown: TierBreakdown;
}

// Batch-score every live memory and bucket into tiers. Pure computation —
// persistence is a separate concern (see persistRetention). Skips
// soft-deleted items so tombstones don't distort tier counts.
export function scoreAll<T extends ForgettableMemory>(
  items: T[],
  opts: {
    weights?: RetentionWeights;
    thresholds?: TierThresholds;
    now?: number;
  } = {},
): ScoreAllResult {
  const now = opts.now ?? Date.now();
  const thresholds = opts.thresholds ?? DEFAULT_TIER_THRESHOLDS;
  const breakdown: TierBreakdown = { hot: 0, warm: 0, cold: 0, evictable: 0 };
  const scored: ScoredMemory[] = [];
  for (const m of items) {
    if (m.deleted) continue;
    const score = retentionScore(m, opts.weights, now);
    const tier = classifyTier(score, thresholds);
    breakdown[tier]++;
    scored.push({ id: m.id, score, tier });
  }
  scored.sort((a, b) => b.score - a.score);
  return { scored, breakdown };
}
