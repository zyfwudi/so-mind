export type {
  PgConnectionOptions,
  PgPoolLike,
  PgQueryable,
  PgClientLike,
  PgQueryResult,
} from './client.js';
export { PgVectorStore, type PgVectorStoreOptions } from './vector-store.js';
export { PgFtsIndex, type PgFtsIndexOptions } from './fts-index.js';
export { PgGraphStore, type PgGraphStoreOptions, PG_GRAPH_SCHEMA_VERSION } from './graph-store.js';
export {
  PgDocStore,
  PgRecordManager,
  PgMemoryStatsStore,
  type PgDocStoreOptions,
  type PgRecordManagerOptions,
  type PgStatsStoreOptions,
} from './aux-stores.js';
export { matchToTsquery } from './tsquery.js';
export type { PostgresOptions } from './open.js';
