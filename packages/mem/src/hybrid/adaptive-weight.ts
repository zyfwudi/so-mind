/**
 * Score-distribution-aware fusion weighting.
 *
 * Each retrieval stream's *score distribution shape* is an unsupervised
 * signal of how confident that stream is on THIS query: a steep drop-off
 * (top hit far above the rest) means the retriever discriminated well and
 * deserves more weight; a flat distribution (everything scores alike) means
 * it couldn't tell candidates apart and should be dialed down.
 *
 * This is a pure function — same inputs always yield the same weights, no
 * feedback signal, no online state. It is "adaptive" (reacts to the query's
 * candidate set) but never "learning" (never updated from result outcomes),
 * which keeps recall reproducible on the benchmark. The multipliers it
 * applies are bounded and every one is reported in `reasons`, so a caller
 * can answer "why did vector outweigh fts on this query?".
 *
 * Mirrors the spirit of `forget/decay.ts` adaptiveDecay: dial a knob from a
 * runtime statistic rather than a hardcoded constant.
 */

/** One stream's raw output for a single query, used to shape its weight. */
export interface StreamSignal {
  /** Stream identifier — must match the key used in `basePreset`. */
  name: string;
  /** Raw scores from this stream, in rank order (best first). */
  scores: number[];
  /** Number of hits the stream returned. May exceed `scores.length` if the
   *  caller only sampled top scores; defaults to `scores.length`. */
  hitCount?: number;
}

/** Per-stream breakdown of how its final weight was derived. */
export interface AdaptiveWeightReason {
  /** Base weight from the preset (post route-rule). */
  base: number;
  /** Multiplier from score gap (top-1 vs median-of-rest). >1 boosts, <1 dampens. */
  gapFactor: number;
  /** Multiplier from hit coverage. ≤1: thin result sets are dampened. */
  coverageFactor: number;
  /** Weight after factors, before cross-stream normalization. */
  raw: number;
  /** Final normalized weight (sums to 1 across streams). */
  final: number;
}

export interface AdaptiveWeightResult {
  /** Stream name → final normalized weight. */
  weights: Record<string, number>;
  /** Stream name → derivation breakdown (explainability). */
  reasons: Record<string, AdaptiveWeightReason>;
}

export interface AdaptiveWeightOptions {
  /**
   * Bounds for the gap factor. A steep score cliff pushes toward `gapMax`,
   * a flat distribution toward `gapMin`. Calibrated by the offline fusion
   * weight sweep (`so-memory-bench --fusion-sweep`).
   */
  gapMin?: number;
  gapMax?: number;
  /**
   * Hit count at/above which the coverage factor saturates to 1.0. Below it
   * the factor scales down linearly to `coverageFloor`, so a stream that
   * returned only 1–2 hits is trusted a bit less.
   */
  coverageSaturation?: number;
  /** Lowest coverage factor (applied when a stream returned a single hit). */
  coverageFloor?: number;
}

const DEFAULTS: Required<AdaptiveWeightOptions> = {
  gapMin: 0.5,
  gapMax: 1.5,
  coverageSaturation: 5,
  coverageFloor: 0.6,
};

/**
 * Compute per-stream fusion weights from score distributions.
 *
 *   weight = base × gapFactor × coverageFactor        (then normalized)
 *
 * A stream absent from `basePreset` falls back to base 1.0. Empty streams
 * (no scores) get their base weight with neutral factors — they contribute
 * nothing to fusion anyway since they have no hits.
 */
export function adaptiveFuseWeights(
  signals: StreamSignal[],
  basePreset: Record<string, number>,
  opts: AdaptiveWeightOptions = {},
): AdaptiveWeightResult {
  const o = { ...DEFAULTS, ...opts };
  const reasons: Record<string, AdaptiveWeightReason> = {};

  let rawTotal = 0;
  for (const sig of signals) {
    const base = basePreset[sig.name] ?? 1.0;
    const gapFactor = computeGapFactor(sig.scores, o);
    const coverageFactor = computeCoverageFactor(sig.hitCount ?? sig.scores.length, o);
    const raw = base * gapFactor * coverageFactor;
    rawTotal += raw;
    reasons[sig.name] = { base, gapFactor, coverageFactor, raw, final: 0 };
  }

  const weights: Record<string, number> = {};
  for (const sig of signals) {
    const r = reasons[sig.name];
    // Normalize so weights sum to 1, matching the router's existing totalW
    // normalization. If everything zeroed out, fall back to uniform.
    const final = rawTotal > 0 ? r.raw / rawTotal : 1 / Math.max(signals.length, 1);
    r.final = final;
    weights[sig.name] = final;
  }

  return { weights, reasons };
}

/**
 * Gap factor from how far the top score stands out from the rest, measured
 * *relative to the top's own magnitude* (not range-normalized). A stream
 * where rank-1 dominates its runners-up discriminated well → factor toward
 * gapMax; a stream where everything scores alike → factor toward gapMin.
 *
 *   gap = (top - median(rest)) / |top|      clamped to [0, 1]
 *
 * The "rest" is summarized by its *median*, not mean: median ignores a few
 * high outliers, so a stream with several strong hits (e.g. [0.9, 0.85, 0.1,
 * 0.1, 0.1]) is still recognized as confident rather than being pulled toward
 * "flat" by the mean of a bimodal set. This matches the intent documented on
 * `AdaptiveWeightReason.gapFactor`.
 *
 * Range normalization is deliberately avoided: it destroys the flat signal
 * (a distribution like [0.51, 0.5, 0.5] range-normalizes to look maximally
 * peaked). Dividing by |top| keeps the metric scale-relative, so it behaves
 * for cosine, BM25, and path scores alike, and stays correct for negative
 * scores (numerator is always ≥ 0 since `top` is the max).
 */
function computeGapFactor(scores: number[], o: Required<AdaptiveWeightOptions>): number {
  if (scores.length < 2) return 1.0; // no distribution to read — stay neutral
  const top = Math.max(...scores);
  const restVals = excludeOneMax(scores, top);
  const midRest = restVals.length ? median(restVals) : top;
  const mag = Math.abs(top);
  if (mag < 1e-9) return 1.0; // scores ≈ 0 → no reliable scale → neutral
  const gap = clamp01((top - midRest) / mag);
  return o.gapMin + (o.gapMax - o.gapMin) * gap;
}

/** Median of a non-empty array. Does not mutate the input. */
function median(vals: number[]): number {
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Return all scores with a single occurrence of `maxVal` removed. */
function excludeOneMax(scores: number[], maxVal: number): number[] {
  const out: number[] = [];
  let removed = false;
  for (const s of scores) {
    if (!removed && s === maxVal) {
      removed = true;
      continue;
    }
    out.push(s);
  }
  return out;
}

function computeCoverageFactor(hitCount: number, o: Required<AdaptiveWeightOptions>): number {
  if (hitCount >= o.coverageSaturation) return 1.0;
  if (hitCount <= 1) return o.coverageFloor;
  // linear ramp from coverageFloor (at 1 hit) up to 1.0 (at saturation).
  const t = (hitCount - 1) / (o.coverageSaturation - 1);
  return o.coverageFloor + (1 - o.coverageFloor) * t;
}

function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}
