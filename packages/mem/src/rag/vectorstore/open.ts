import { resolve } from 'node:path';
import { SqliteVectorStore } from './sqlite.js';
import type { VectorStore } from './types.js';
import type { EmbedderProviderInfo } from '../embeddings/types.js';
import { closeDatabase } from '../../shared/sqlite-driver.js';

type Meta = Record<string, unknown>;

/** Default vector collection → `vec_main*` tables. */
const DEFAULT_COLLECTION = 'main';

export interface OpenVectorStoreOptions {
  dbPath: string;
  /** Collection → `vec_{collection}*` tables. Default `main`. */
  collection?: string;
  dimensions: number;
  /** Embedder identity for reindex detection on backend change. */
  provider?: EmbedderProviderInfo;
  /** Force-disable sqlite-vec (tests / unsupported platforms). */
  disableSqliteVec?: boolean;
}

export interface OpenedVectorStore<M extends Meta = Meta> {
  vectorStore: VectorStore<M>;
  close(): void;
}

/**
 * Open a standalone SQLite vector store + its recall (`VectorRetriever`).
 * Async: sqlite-vec needs a one-time `init()`.
 *
 * This is the "I only want vectors" entry. It builds exactly the vec_* tables
 * and nothing else. Connection-sharing: the sqlite driver pools one connection
 * per resolved path, so opening two stores at the same path shares it and a
 * single `close()` tears it down for both. Independent single-store usage
 * gives each store its own path; use `openMemoryStore` to co-locate several.
 */
export async function openVectorStore<M extends Meta = Meta>(
  opts: OpenVectorStoreOptions,
): Promise<OpenedVectorStore<M>> {
  const dbPath = resolve(opts.dbPath);
  const store = new SqliteVectorStore<M>({
    dbPath,
    collection: opts.collection ?? DEFAULT_COLLECTION,
    dimensions: opts.dimensions,
    provider: opts.provider,
    disableSqliteVec: opts.disableSqliteVec,
  });
  await store.init();
  return {
    vectorStore: store,
    close: () => closeDatabase(dbPath),
  };
}
