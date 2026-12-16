import { recordAudit } from '../../shared/audit.js';
import type { TextSplitter } from '../documents/splitter.js';
import type { Embedder } from '../embeddings/types.js';
import type { DocStore } from '../retriever/docstore.js';
import type { DocumentInterface } from '../types.js';
import type { VectorStore } from './types.js';

export interface ReindexVectorStoreOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  vectorStore: VectorStore<M>;
  /** New embedder to re-embed the corpus with. Must match the store's dims. */
  newEmbedder: Embedder;
  docStore?: DocStore<M>;
  /** Explicit replay source. Overrides `docStore` when both are supplied. */
  source?: AsyncIterable<[string, DocumentInterface<M>]>;
  splitter?: TextSplitter;
  /** Metadata key carrying the parent sourceId on each chunk. Default `source`. */
  sourceIdKey?: string;
  /** Parents processed per embed+write batch. Default 128. */
  batchSize?: number;
  /** Progress callback fired after each batch commits. */
  onProgress?: (progress: ReindexProgress) => void;
}

export interface ReindexProgress {
  /** Parents processed so far. */
  reindexed: number;
  /** Chunks written so far. */
  chunks: number;
}

export interface ReindexResult {
  /** Parent documents re-embedded and written. */
  reindexed: number;
  /** Total chunks written across all parents. */
  chunks: number;
  /** Parents skipped (empty content). */
  skipped: number;
  /** Number of embed+write batches committed. */
  batches: number;
  /** Wall-clock duration in milliseconds. */
  elapsedMs: number;
}

export async function reindexVectorStore<
  M extends Record<string, unknown> = Record<string, unknown>,
>(opts: ReindexVectorStoreOptions<M>): Promise<ReindexResult> {
  const { vectorStore, newEmbedder, splitter } = opts;
  const sourceIdKey = opts.sourceIdKey ?? 'source';
  const batchSize = opts.batchSize ?? 128;
  if (batchSize <= 0) throw new Error('reindexVectorStore: batchSize must be positive');
  if (newEmbedder.dimensions !== vectorStore.dimensions) {
    throw new Error(
      `reindexVectorStore: embedder dim ${newEmbedder.dimensions} != store dim ${vectorStore.dimensions}`,
    );
  }

  const source = resolveSource(opts);

  const started = Date.now();
  let reindexed = 0;
  let chunks = 0;
  let skipped = 0;
  let batches = 0;

  let buffer: DocumentInterface<M>[] = [];
  let parentsInBuffer = 0;

  const flush = async (): Promise<void> => {
    if (buffer.length === 0) return;
    // addDocuments embeds via newEmbedder and writes to the (already-reset) store.
    await vectorStore.addDocuments(buffer, newEmbedder);
    chunks += buffer.length;
    reindexed += parentsInBuffer;
    batches += 1;
    buffer = [];
    parentsInBuffer = 0;
    opts.onProgress?.({ reindexed, chunks });
  };

  for await (const [sourceId, parent] of source) {
    if (!parent.pageContent || parent.pageContent.trim().length === 0) {
      skipped += 1;
      continue;
    }
    // Re-chunk exactly as remember() does, so ids/metadata line up.
    const parentChunks: DocumentInterface<M>[] = splitter
      ? await splitter.splitDocuments([parent as DocumentInterface<M>])
      : [parent];
    for (const c of parentChunks) {
      (c.metadata as Record<string, unknown>)[sourceIdKey] = sourceId;
    }
    buffer.push(...parentChunks);
    parentsInBuffer += 1;
    if (parentsInBuffer >= batchSize) await flush();
  }
  await flush();

  const result: ReindexResult = {
    reindexed,
    chunks,
    skipped,
    batches,
    elapsedMs: Date.now() - started,
  };
  recordAudit('rag_reindex_vectorstore', newEmbedder.name, 'system', { ...result });
  return result;
}

function resolveSource<M extends Record<string, unknown>>(
  opts: ReindexVectorStoreOptions<M>,
): AsyncIterable<[string, DocumentInterface<M>]> {
  if (opts.source) return opts.source;
  const docStore = opts.docStore;
  if (!docStore) {
    throw new Error('reindexVectorStore: provide either `source` or a `docStore`');
  }
  if (typeof docStore.listAll !== 'function') {
    throw new Error(
      'reindexVectorStore: docStore does not implement `listAll` — pass an explicit `source` iterator instead',
    );
  }
  return docStore.listAll();
}
