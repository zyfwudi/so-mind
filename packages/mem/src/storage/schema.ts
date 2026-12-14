/**
 * Centralized storage naming — the single source of truth for every table
 * prefix, collection, and namespace the unified `MemoryStore` uses.
 *
 * Follows the common `KV` constant-object pattern:
 * instead of scattering magic strings across subsystems, all names live
 * here. Adding a store = adding a line; renaming is type-checked.
 *
 * These names determine the physical table prefixes inside the shared
 * `memory.db`:
 *   vectorCollection 'main'    → vec_main / vec_main_meta / vec_main_catalog
 *   ftsIndexName      'main'    → main_docs / main_fts / main_meta / main_terms
 *   recordNamespace   'default' → rag_records_default
 *   statsNamespace    'default' → mem_stats_default
 *   docCollection     'main'    → docs_main
 * The graph store uses fixed `graph_*` tables (no namespace parameter).
 *
 * Because they map to distinct prefixes, all of these coexist in one SQLite
 * file with no collision — which is exactly what lets the facade collapse
 * five separate files into one.
 */
export const STORAGE = {
  /** VectorStore collection → `vec_{collection}*` tables. */
  vectorCollection: 'main',
  /** FtsSearchIndex schema name → `{name}_docs` / `{name}_fts` / ... tables. */
  ftsIndexName: 'main',
  /** RecordManager namespace → `rag_records_{namespace}` table. */
  recordNamespace: 'default',
  /** MemoryStatsStore namespace → `mem_stats_{namespace}` table. */
  statsNamespace: 'default',
  /** DocStore collection → `docs_{collection}` table (parent documents). */
  docCollection: 'main',

  /** Cold store filename (indexed, queried: vectors / graph / fts / records / stats). */
  coldDbFile: 'memory.db',
  /** Hot store filename (high-frequency append: audit / event stream). */
  hotDbFile: 'memory-hot.db',

  /** Audit table name inside the hot db. */
  auditTable: 'audit',
} as const;

export type StorageNames = typeof STORAGE;
