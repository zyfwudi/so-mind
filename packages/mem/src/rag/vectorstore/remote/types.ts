import type { Embedder } from '../../embeddings/types.js';
import type { DocumentInterface } from '../../types.js';

export interface RemoteRecord<M extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  content: string;
  metadata: M;
  /** Optional — present when the remote returns it (e.g. for client-side MMR). */
  vector?: Float32Array;
  /** Server-side score; semantics (cosine/dot/L2) defined per backend. */
  score?: number;
}

export interface RemoteQueryOptions {
  k?: number;
  /** Opaque server-side filter; passed verbatim to the backend SDK. */
  filter?: unknown;
  /** Request the server to also return embeddings (when supported). */
  includeVectors?: boolean;
}

export interface RemoteVectorStore<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  readonly dimensions: number;

  upsert(
    records: Array<{
      id: string;
      vector: Float32Array;
      content: string;
      metadata: M;
    }>,
  ): Promise<void>;

  /** Query by a precomputed vector. Embedding is the caller's responsibility. */
  queryByVector(vector: Float32Array, opts?: RemoteQueryOptions): Promise<RemoteRecord<M>[]>;

  /** Optional convenience for backends with server-side embedding. */
  queryByText?(text: string, opts?: RemoteQueryOptions): Promise<RemoteRecord<M>[]>;

  delete(ids: string[]): Promise<void>;
  count?(): Promise<number>;
  close?(): void;
}

export interface WrappedRemoteOptions {
  embedder?: Embedder;
}

export type RemoteDocumentInput<M extends Record<string, unknown>> = DocumentInterface<M>;
