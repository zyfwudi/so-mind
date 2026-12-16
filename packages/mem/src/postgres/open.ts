import type { GraphStore } from '../graph/types.js';
import type { RecordManager } from '../rag/indexing/record-manager.js';
import type { EmbedderProviderInfo } from '../rag/embeddings/types.js';
import type { DocStore } from '../rag/retriever/docstore.js';
import type { MemoryStatsStore } from '../rag/retriever/memory-ranker.js';
import type { DocumentInterface } from '../rag/types.js';
import type { VectorStore } from '../rag/vectorstore/types.js';
import type { IndexSchema, SearchIndex } from '../search/types.js';
import type { TokenizerOptions } from '../search/fts/tokenizer.js';
import { type PgConnectionOptions, type PgPoolLike, resolvePgPool } from './client.js';
import { PgFtsIndex } from './fts-index.js';
import { PgGraphStore } from './graph-store.js';
import { PgDocStore, PgMemoryStatsStore, PgRecordManager } from './aux-stores.js';
import { PgVectorStore } from './vector-store.js';

type Meta = Record<string, unknown>;

/**
 * Status: the SQL execution paths in this module have never been run against a
 * real server in this repo — `pg` is not installed and `SO_MEMORY_TEST_PG_URL`
 * is unset, so `test/postgres.integration.test.ts` skips. Unit coverage is
 * limited to the pure helpers (tsquery conversion, identifier quoting). Treat
 * this adapter as reviewed-but-unverified until that integration run is green.
 */
export interface PostgresOptions extends PgConnectionOptions {
  /** Postgres schema for every table (created if missing). Default: search_path. */
  schema?: string;
}

export interface PostgresNames {
  vectorCollection: string;
  ftsIndexName: string;
  recordNamespace: string;
  statsNamespace: string;
  docCollection: string;
}

export interface PostgresAssemblyInput {
  postgres: PostgresOptions;
  names: PostgresNames;
  dimensions?: number;
  vectorProvider?: EmbedderProviderInfo;
  tokenizer?: TokenizerOptions;
  ftsSchema: IndexSchema<DocumentInterface<Meta>>;
  /** Components the caller already supplied; those are not built. */
  skip: { vectorStore: boolean; fts: boolean; graph: boolean; docStore: boolean };
  enable: { fts: boolean; graph: boolean; stats: boolean; recordManager: boolean };
}

export interface PostgresAssembly {
  pool: PgPoolLike;
  vectorStore?: VectorStore<Meta>;
  needsReindex: boolean;
  fts?: SearchIndex<DocumentInterface<Meta>>;
  graph?: GraphStore;
  recordManager?: RecordManager;
  stats?: MemoryStatsStore;
  docStore?: DocStore<Meta>;
  /** Ends the pool only when we created it; a caller-supplied pool is left open. */
  close(): Promise<void>;
}

/**
 * Build every Postgres-backed store over ONE pool. Tables are created eagerly
 * so a bad connection / missing pgvector fails at open time, not mid-recall.
 */
export async function assemblePostgres(inp: PostgresAssemblyInput): Promise<PostgresAssembly> {
  const { pool, owned } = await resolvePgPool(inp.postgres);
  const schema = inp.postgres.schema;
  const out: PostgresAssembly = {
    pool,
    needsReindex: false,
    async close() {
      if (owned) await pool.end();
    },
  };
  try {
    if (!inp.skip.vectorStore) {
      if (!inp.dimensions || inp.dimensions <= 0) {
        throw new Error('openMemoryStore: dimensions is required for the postgres vector store');
      }
      const v = new PgVectorStore<Meta>({
        pool,
        schema,
        collection: inp.names.vectorCollection,
        dimensions: inp.dimensions,
        provider: inp.vectorProvider,
      });
      out.needsReindex = (await v.init()).needsReindex;
      out.vectorStore = v;
    }
    if (!inp.skip.fts && inp.enable.fts) {
      const f = new PgFtsIndex<DocumentInterface<Meta>>({
        pool,
        schema,
        index: inp.ftsSchema,
        tokenizer: inp.tokenizer,
      });
      await f.init();
      out.fts = f;
    }
    if (!inp.skip.graph && inp.enable.graph) {
      const g = new PgGraphStore({ pool, schema });
      await g.init();
      out.graph = g;
    }
    if (inp.enable.recordManager) {
      out.recordManager = new PgRecordManager({
        pool,
        schema,
        namespace: inp.names.recordNamespace,
      });
    }
    if (inp.enable.stats) {
      out.stats = new PgMemoryStatsStore({ pool, schema, namespace: inp.names.statsNamespace });
    }
    if (!inp.skip.docStore) {
      out.docStore = new PgDocStore<Meta>({ pool, schema, collection: inp.names.docCollection });
    }
  } catch (e) {
    await out.close().catch(() => {});
    throw e;
  }
  return out;
}
