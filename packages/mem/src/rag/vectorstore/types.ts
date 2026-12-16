import type { DocumentInterface } from '../types.js';
import type { Embedder } from '../embeddings/types.js';

export interface VectorRecord<M extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  vector: Float32Array;
  content: string;
  metadata: M;
  createdAt?: number;
}

export type MetadataFilter = ((record: VectorRecord) => boolean) | Record<string, unknown>;

export interface VectorSearchOptions {
  k?: number;
  filter?: MetadataFilter;
  minScore?: number;
  principals?: readonly string[];
}

export interface MMRSearchOptions extends VectorSearchOptions {
  fetchK?: number;
  lambda?: number;
}

export interface ScoredVectorRecord<M extends Record<string, unknown> = Record<string, unknown>> {
  record: VectorRecord<M>;
  score: number;
}

export interface VectorStore<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly dimensions: number;
  /** True when the store is running in a degraded / fallback path. */
  isDegraded?(): boolean;

  addVectors(records: VectorRecord<M>[]): Promise<void>;
  addDocuments(docs: DocumentInterface<M>[], embedder: Embedder): Promise<string[]>;
  similaritySearch(
    vector: Float32Array,
    opts?: VectorSearchOptions,
  ): Promise<ScoredVectorRecord<M>[]>;
  maxMarginalRelevanceSearch(
    vector: Float32Array,
    opts: MMRSearchOptions,
  ): Promise<ScoredVectorRecord<M>[]>;
  delete(ids: string[]): Promise<void>;
  count(): Promise<number>;
  close(): void;
}
