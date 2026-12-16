const MS_PER_DAY = 24 * 60 * 60 * 1000;
const FLOOR = 0.05;

export interface DecayInput {
  strength: number;
  reinforcements: number;
  daysSince: number;
  importance?: number;
  // Optional conceptual layer tag. Kept as a plain string so the forget
  // module stays decoupled from the layers module — callers map their own
  // 'L0'/'L1'/'L2' (or any scheme) to decay multipliers.
  layer?: string;
}

export type DecayFn = (input: DecayInput) => number;

export function exponentialDecay(decayPeriodDays = 7): DecayFn {
  return ({ strength, daysSince }) => {
    if (daysSince <= 0) return strength;
    const periods = daysSince / decayPeriodDays;
    return Math.max(FLOOR, strength * 0.9 ** periods);
  };
}

// Ebbinghaus retention R = exp(-t / S). S grows with reinforcements
// so well-rehearsed memories decay slower (spacing effect).
export function ebbinghausDecay(
  opts: { baseS?: number; reinforceBoost?: number } = {},
): DecayFn {
  const baseS = opts.baseS ?? 5;
  const k = opts.reinforceBoost ?? 0.5;
  return ({ strength, daysSince, reinforcements }) => {
    if (daysSince <= 0) return strength;
    const S = baseS * (1 + k * reinforcements);
    return Math.max(FLOOR, strength * Math.exp(-daysSince / S));
  };
}

// Wickelgren's power law R = (1 + t)^(-d). d shrinks with reinforcements.
// Better fit than exponential for long-tail retention curves observed in
// human memory studies.
export function powerLawDecay(
  opts: { baseD?: number; reinforceShrink?: number } = {},
): DecayFn {
  const baseD = opts.baseD ?? 0.4;
  const shrink = opts.reinforceShrink ?? 0.05;
  return ({ strength, daysSince, reinforcements }) => {
    if (daysSince <= 0) return strength;
    const d = Math.max(0.05, baseD - shrink * reinforcements);
    return Math.max(FLOOR, strength * (1 + daysSince) ** -d);
  };
}

// Per-item adaptive: high access rate → longer half-life. Solves the
// "hot keys" problem a flat 0.9^periods decay can't handle:
// frequently-accessed items shouldn't bleed strength at the same rate
// as cold ones.
export function adaptiveDecay(
  opts: { halfLifeDays?: number; rateBoost?: number } = {},
): DecayFn {
  const halfLife = opts.halfLifeDays ?? 14;
  const boost = opts.rateBoost ?? 5;
  return ({ strength, daysSince, reinforcements, importance = 0 }) => {
    if (daysSince <= 0) return strength;
    const accessRate = reinforcements / Math.max(1, daysSince);
    const effectiveHalfLife = halfLife * (1 + boost * accessRate + 2 * importance);
    const lambda = Math.log(2) / effectiveHalfLife;
    return Math.max(FLOOR, strength * Math.exp(-lambda * daysSince));
  };
}

// Layer-aware decay: wraps any base DecayFn and scales elapsed time by a
// per-layer multiplier before delegating. Multiplier > 1 ages a memory
// faster (raw evidence should fade), < 1 slower (distilled persona should
// persist). Layers absent from the map (or items with no layer) fall back
// to 1.0 — identical to the undecorated base. This keeps the forget module
// decoupled from the layers module: the caller owns the label→rate mapping.
export type LayerDecayWeights = Record<string, number>;

// Sensible default for an L0/L1/L2 pyramid. Callers may override.
export const DEFAULT_LAYER_DECAY_WEIGHTS: LayerDecayWeights = {
  L0: 2.0,
  L1: 1.0,
  L2: 0.4,
};

// Recommended layered-forget preset, derived from the decay sensitivity
// sweep. This region
// lands on the "knee": L0 raw facts age out while L1 summaries and the L2
// persona survive to bridge them via sourceIds — forgetting redundant
// evidence without losing answerability. Pair with layerAwareDecay:
//
//   const decay = layerAwareDecay(
//     exponentialDecay(RECOMMENDED_LAYERED_FORGET.decayPeriodDays),
//     RECOMMENDED_LAYERED_FORGET.weights,
//   );
//   // evict when decayed strength < RECOMMENDED_LAYERED_FORGET.evictThreshold
export const RECOMMENDED_LAYERED_FORGET = {
  decayPeriodDays: 7,
  evictThreshold: 0.2,
  weights: DEFAULT_LAYER_DECAY_WEIGHTS,
} as const;

export function layerAwareDecay(
  base: DecayFn,
  weights: LayerDecayWeights = DEFAULT_LAYER_DECAY_WEIGHTS,
): DecayFn {
  return (input) => {
    const mult = input.layer !== undefined ? (weights[input.layer] ?? 1) : 1;
    if (mult === 1) return base(input);
    return base({ ...input, daysSince: input.daysSince * mult });
  };
}

export interface DecayableItem {
  strength: number;
  reinforcements: number;
  lastAccessedAt?: string;
  lastDecayedAt?: string;
  updatedAt: string;
  importance?: number;
  layer?: string;
}

export function applyDecay<T extends DecayableItem>(
  items: T[],
  decay: DecayFn,
  now = Date.now(),
): void {
  for (const item of items) {
    // Persisted strength already contains the decay up to `lastDecayedAt`, so only
    // the span since then is applied; an access after it restarts the clock.
    const lastAccess = new Date(item.lastAccessedAt || item.updatedAt).getTime();
    const decayedAt = item.lastDecayedAt ? new Date(item.lastDecayedAt).getTime() : 0;
    const daysSince = (now - Math.max(lastAccess, decayedAt)) / MS_PER_DAY;
    item.lastDecayedAt = new Date(now).toISOString();
    item.strength = decay({
      strength: item.strength,
      reinforcements: item.reinforcements,
      daysSince,
      importance: item.importance,
      layer: item.layer,
    });
  }
}
