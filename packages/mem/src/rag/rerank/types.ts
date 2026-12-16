import type { DocumentInterface } from '../types.js';

export interface ScoredDoc<M extends Record<string, unknown> = Record<string, unknown>> {
  doc: DocumentInterface<M>;
  score: number;
}

export interface RerankerOptions {
  /** Truncate output to this many docs after scoring. */
  topK?: number;
  /** Drop docs with score below this threshold. */
  threshold?: number;
}

/**
 * Re-score and filter a candidate set against a query. Generalizes
 * "reranker", "score-threshold filter", and "LLM-based compressor" — any
 * transform that takes scored candidates and returns a possibly smaller
 * set of scored candidates fits this contract.
 *
 * Mirrors langchainjs's `BaseDocumentCompressor` but typed for the local
 * scored shape.
 */
export interface Reranker<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  compress(
    docs: ScoredDoc<M>[],
    query: string,
    opts?: RerankerOptions,
  ): Promise<ScoredDoc<M>[]>;
}
