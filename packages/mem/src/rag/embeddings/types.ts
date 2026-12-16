import type { Asset } from '../types.js';

export interface EmbedderProviderInfo {
  provider: string;
  model: string;
  dimensions: number;
}

/**
 * Retrieval role of a text being embedded. Asymmetric models (Cohere
 * `inputType`, Jina `task`, e5/bge `query:`/`passage:` prefixes) encode a
 * query and a document differently; symmetric models ignore the distinction.
 */
export type EmbedInputType = 'query' | 'document';

export interface Embedder {
  readonly name: string;
  readonly model?: string;
  readonly dimensions: number;
  /**
   * True when `embedQuery` and `embedDocuments` produce role-specific vectors
   * (e.g. via prefixes or inputType). Undefined/false means symmetric — the
   * two entry points are interchangeable. Consumers may use this to decide
   * whether re-embedding as a query is meaningful.
   */
  readonly asymmetric?: boolean;
  embedQuery(text: string): Promise<Float32Array>;
  embedDocuments(texts: string[]): Promise<Float32Array[]>;
  embedImage?(src: string | Buffer): Promise<Float32Array>;
  embedAsset?(asset: Asset): Promise<Float32Array>;
}
