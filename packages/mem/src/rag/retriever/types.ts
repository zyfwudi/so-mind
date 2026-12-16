import type { ConfidenceReason } from '../../hybrid/confidence-rerank.js';
import type { ConsistencyReason } from '../../hybrid/consistency-vote.js';
import type { DocumentInterface, QueryInput } from '../types.js';

/** One stream's share of a single fused hit. */
export interface HitStreamContribution {
  /** 1-based rank of the hit within that stream (after collapsing chunks to their source). */
  rank: number;
  /** The stream's raw score (cosine, BM25, path score, …) — not comparable across streams. */
  score: number;
  /** RRF term this stream added to the fused score: `weight / (k + rank)`. */
  contribution: number;
}

/**
 * Explainability payload attached to a hit when adaptive fusion runs. Lets a
 * caller answer "which route surfaced this, and how were the fusion weights
 * derived for this query" without a black-box score.
 */
export interface RetrievalExplain {
  /** Route whose stream ranked this hit best. */
  winnerRoute: string;
  fuseWeights?: Record<string, number>;
  reasons?: Record<
    string,
    { base: number; gapFactor: number; coverageFactor: number; raw: number; final: number }
  >;
  streams?: Record<string, HitStreamContribution>;
  /** Query shape the routing rules read (query-level). */
  features?: { wordCount: number; looksKeyword: boolean; looksQuestion: boolean };
  /**
   * Confidence-rerank breakdown for THIS hit (populated only when confidence
   * reranking ran). Answers "why was this hit demoted after fusion?".
   */
  confidence?: ConfidenceReason;
  consistency?: ConsistencyReason;
}

export interface RetrievedDocument<M extends Record<string, unknown> = Record<string, unknown>> {
  doc: DocumentInterface<M>;
  score: number;
  /** Stream / retriever name that produced this hit. */
  source: string;
  /** Populated only when adaptive fusion ran with explainability enabled. */
  explain?: RetrievalExplain;
}

export interface Retriever<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  getRelevantDocuments(query: QueryInput, k?: number): Promise<RetrievedDocument<M>[]>;
}
