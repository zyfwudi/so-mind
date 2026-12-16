import type { Asset, DocumentInterface } from '../types.js';
import type { Embedder } from '../embeddings/types.js';
import type { TextSplitter } from '../documents/splitter.js';
import {
  defaultModalityRegistry,
  ModalityRegistry,
} from '../modality/index.js';
import type { VectorStore } from '../vectorstore/types.js';
import type { RecordManager } from '../indexing/record-manager.js';
import type { IndexOptions, IndexResult } from '../indexing/types.js';
import { index } from '../indexing/index-fn.js';

export interface IngestOptions {
  /** Assets to ingest. Each is run through its loader before splitting. */
  assets: Asset[];
  vectorStore: VectorStore;
  embedder: Embedder;
  splitter?: TextSplitter;
  registry?: ModalityRegistry;
  recordManager?: RecordManager;
  indexOptions?: IndexOptions;
}

export interface IngestResult {
  totalAssets: number;
  totalDocs: number;
  totalChunks: number;
  indexed?: IndexResult;
}

/**
 * High-level ingest pipeline:
 *
 *   1. Resolve a loader per asset via the modality registry.
 *   2. Stream Documents from each loader.
 *   3. Optionally split with a TextSplitter (recommended for any non-trivial corpus).
 *   4. Either:
 *      - upsert directly to the vector store (no record manager), or
 *      - run through the incremental `index()` API (with a record manager).
 *
 * The pipeline is intentionally thin — it does not own a default splitter
 * or a default embedder. Callers wire the pieces they want.
 */
export async function ingest(opts: IngestOptions): Promise<IngestResult> {
  const registry = opts.registry ?? defaultModalityRegistry;
  const result: IngestResult = {
    totalAssets: opts.assets.length,
    totalDocs: 0,
    totalChunks: 0,
  };

  const allChunks: DocumentInterface[] = [];

  for (const asset of opts.assets) {
    const loader = registry.resolve(asset);
    if (!loader) {
      throw new Error(`ingest: no AssetLoader registered for modality '${asset.modality}'`);
    }
    const docs: DocumentInterface[] = [];
    for await (const doc of loader.load(asset)) {
      docs.push(doc);
    }
    result.totalDocs += docs.length;

    const chunks = opts.splitter ? await opts.splitter.splitDocuments(docs) : docs;
    result.totalChunks += chunks.length;
    allChunks.push(...chunks);
  }

  if (opts.recordManager) {
    result.indexed = await index({
      docs: allChunks,
      vectorStore: opts.vectorStore,
      embedder: opts.embedder,
      recordManager: opts.recordManager,
      options: opts.indexOptions,
    });
  } else {
    if (allChunks.length > 0) await opts.vectorStore.addDocuments(allChunks, opts.embedder);
  }

  return result;
}
