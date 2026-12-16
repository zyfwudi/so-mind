import { resolve } from 'node:path';
import { SqliteGraphStore } from './store';
import type { GraphStore } from './types';

export interface OpenGraphStoreOptions {
  dbPath: string;
}

export interface OpenedGraphStore {
  graph: GraphStore;
  close(): void;
}

/**
 * Open a standalone SQLite knowledge-graph store (retrieval via graph/
 * `searchByEntities` / `expandFromIds` / traversal). Builds only graph_* tables.
 * See vectorstore `openVectorStore` for connection-sharing semantics.
 */
export function openGraphStore(opts: OpenGraphStoreOptions): OpenedGraphStore {
  const dbPath = resolve(opts.dbPath);
  const graph = new SqliteGraphStore(dbPath);
  return { graph, close: () => graph.close() };
}
