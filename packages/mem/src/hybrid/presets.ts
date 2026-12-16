/**
 * Fusion weight presets.
 *
 * These are the base RRF weights each retrieval route contributes before the
 * query router's per-query rules and (optionally) adaptive score-shape
 * factors adjust them. Historically these lived as bare literals inside
 * `Memory.buildRouter` with no data behind them; they are centralized here
 * so the offline weight sweep can calibrate a single source of truth.
 *
 * Mirrors `forget/decay.ts` RECOMMENDED_LAYERED_FORGET: a named constant with
 * a pointer to the benchmark that justifies it, rather than a magic number
 * scattered at the call site.
 *
 * NOTE: the current values reproduce the pre-existing hardcoded defaults so
 * this refactor is behavior-neutral. Run `so-memory-bench --fusion-sweep` to
 * recalibrate these.
 */
export interface FusionWeightPreset {
  vector: number;
  fts: number;
  graph_fts: number;
  lesson: number;
}

export const RECOMMENDED_FUSION_WEIGHTS: FusionWeightPreset = {
  vector: 1.0,
  fts: 0.8,
  graph_fts: 0.6,
  lesson: 0.7,
};
