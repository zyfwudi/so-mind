export type { DeletionReason, ForgettableMemory } from './types';
export { type ForgetStore, InMemoryForgetStore } from './store';
export {
  adaptiveDecay,
  applyDecay,
  DEFAULT_LAYER_DECAY_WEIGHTS,
  type DecayableItem,
  type DecayFn,
  type DecayInput,
  ebbinghausDecay,
  exponentialDecay,
  layerAwareDecay,
  type LayerDecayWeights,
  powerLawDecay,
  RECOMMENDED_LAYERED_FORGET,
} from './decay';
export {
  type ContradictionPair,
  cosineSim,
  findJaccardDuplicates,
  findVectorDuplicates,
  jaccardSim,
  type Verdict,
} from './contradiction';
export {
  defaultVerdict,
  heuristicVerdict,
  type VerdictLabel,
  type VerdictResult,
} from './heuristic-verdict';
export {
  applyInterference,
  type InterferenceEvent,
  type InterferenceOptions,
} from './interference';
export {
  type CapacityEvictOptions,
  capacityEvict,
  type EvictResult,
  evictStaleSessions,
  gcTombstones,
  hardDelete,
  softDelete,
  type StaleSessionOptions,
  type StaleSessionResult,
} from './eviction';
export {
  classifyTier,
  DEFAULT_TIER_THRESHOLDS,
  DEFAULT_WEIGHTS,
  retentionScore,
  retentionScoreBreakdown,
  type RetentionBreakdown,
  type RetentionTier,
  type RetentionWeights,
  scoreAll,
  type ScoreAllResult,
  type ScoredMemory,
  type TierBreakdown,
  type TierThresholds,
} from './score';
export {
  getRetention,
  persistRetention,
  type PersistRetentionOptions,
  type PersistRetentionResult,
  type RetentionScoreRow,
  type RetentionStore,
} from './retention';
export {
  type ContradictionStrategy,
  sweep,
  type SweepDropExplain,
  type SweepDropReason,
  type SweepExplain,
  type SweepOptions,
  type SweepResult,
} from './sweep';
