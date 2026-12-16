export type {
  FusionOptions,
  HybridResult,
  HybridStreamContribution,
  RetrievalHit,
  RetrievalQuery,
  RetrievalStream,
} from './types';
export { rrfFuse } from './fusion';
export { hybridSearch } from './hybrid';
export {
  adaptiveFuseWeights,
  type StreamSignal,
  type AdaptiveWeightResult,
  type AdaptiveWeightReason,
  type AdaptiveWeightOptions,
} from './adaptive-weight';
export {
  confidenceFactor,
  type ConfidenceSignal,
  type ConfidenceReason,
  type GraphConflictSignal,
  type ConfidenceRerankOptions,
} from './confidence-rerank';
export {
  consistencyVote,
  type VoteHit,
  type VoteVerdict,
  type VoteVerdictLabel,
  type ConsistencyReason,
  type ConsistencyVoteOptions,
  type ConsistencyVoteResult,
} from './consistency-vote';
export {
  RECOMMENDED_FUSION_WEIGHTS,
  type FusionWeightPreset,
} from './presets';

export {
  externalFtsStream,
  type ExternalFtsStreamOptions,
} from './streams/external-fts';
export { nodeFtsStream, type NodeFtsStreamOptions } from './streams/node-fts';
export {
  graphEntityStream,
  type GraphEntityStreamOptions,
} from './streams/graph-entity';
export {
  graphExpandStream,
  type GraphExpandStreamOptions,
} from './streams/graph-expand';
export {
  lessonRecallStream,
  type LessonRecallStreamOptions,
} from './streams/lesson-recall';
