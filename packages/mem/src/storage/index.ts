import { resolve } from 'node:path';
import type { GraphStore } from '../graph/index.js';
import { SqliteGraphStore } from '../graph/index.js';
import { SqliteRecordManager, type RecordManager } from '../rag/indexing/record-manager.js';
import { InMemoryDocStore, SqliteDocStore, type DocStore } from '../rag/retriever/docstore.js';
import {
  InMemoryMemoryStatsStore,
  SqliteMemoryStatsStore,
  type MemoryStatsStore,
} from '../rag/retriever/memory-ranker.js';
import { SqliteVectorStore } from '../rag/vectorstore/sqlite.js';
import type { VectorStore } from '../rag/vectorstore/types.js';
import type { DocumentInterface } from '../rag/types.js';
import type { EmbedderProviderInfo } from '../rag/embeddings/types.js';
import { FtsSearchIndex } from '../search/fts/fts-index.js';
import type { TokenizerOptions } from '../search/fts/tokenizer.js';
import type { IndexSchema, SearchIndex } from '../search/types.js';
import { setAuditSink } from '../shared/audit.js';
import { closeDatabase } from '../shared/sqlite-driver.js';
import { type PostgresOptions, assemblePostgres } from '../postgres/open.js';
import { createSqliteAuditSink } from './audit-sink.js';
import { STORAGE } from './schema.js';

export { STORAGE, type StorageNames } from './schema.js';
export type { PostgresOptions } from '../postgres/open.js';
export { resolveDbPath, type ResolveDbPathOptions } from './paths.js';
export {
  openVectorStore,
  type OpenVectorStoreOptions,
  type OpenedVectorStore,
} from '../rag/vectorstore/open.js';
export {
  openFtsIndex,
  type OpenFtsIndexOptions,
  type OpenedFtsIndex,
} from '../search/fts/open.js';
export {
  openGraphStore,
  type OpenGraphStoreOptions,
  type OpenedGraphStore,
} from '../graph/open.js';

type Meta = Record<string, unknown>;

function defaultDocSchema(): IndexSchema<DocumentInterface<Meta>> {
  return {
    name: STORAGE.ftsIndexName,
    fields: [{ name: 'pageContent', weight: 1 }],
    getId: (d) => d.id ?? '',
    getField: (d, f) =>
      f === 'pageContent' ? d.pageContent : String((d.metadata as Meta)[f] ?? ''),
  };
}

export interface MemoryStoreEnable {
  vector?: boolean;
  fts?: boolean;
  graph?: boolean;
  stats?: boolean;
  recordManager?: boolean;
}

export interface MemoryStoreOptions {
  postgres?: PostgresOptions;
  dir?: string;
  coldDbPath?: string;
  hotDbPath?: string;
  dimensions?: number;
  vectorProvider?: EmbedderProviderInfo;
  disableSqliteVec?: boolean;
  enable?: MemoryStoreEnable;
  audit?: boolean;
  vectorStore?: VectorStore<Meta>;
  fts?: SearchIndex<DocumentInterface<Meta>>;
  tokenizer?: TokenizerOptions;
  docStore?: DocStore<Meta>;
  graph?: GraphStore;
}

export interface MemoryStore {
  vectorStore?: VectorStore<Meta>;
  graph?: GraphStore;
  fts?: SearchIndex<DocumentInterface<Meta>>;
  recordManager?: RecordManager;
  stats: MemoryStatsStore;
  docStore: DocStore<Meta>;
  readonly needsReindex: boolean;
  readonly coldDbPath: string | undefined;
  readonly hotDbPath: string | undefined;
  close(): void | Promise<void>;
}

function pathFor(dir: string | undefined, override: string | undefined, file: string): string {
  if (override) return resolve(override);
  if (dir) return resolve(dir, file);
  throw new Error(`openMemoryStore: provide either 'dir' or an explicit path for ${file}`);
}

async function openPostgresStore(opts: MemoryStoreOptions): Promise<MemoryStore> {
  const enable = opts.enable ?? {};
  const wantVector = enable.vector !== false;
  const asm = await assemblePostgres({
    postgres: opts.postgres as PostgresOptions,
    names: STORAGE,
    dimensions: opts.dimensions,
    vectorProvider: opts.vectorProvider,
    tokenizer: opts.tokenizer,
    ftsSchema: defaultDocSchema(),
    skip: {
      vectorStore: !!opts.vectorStore || !wantVector,
      fts: !!opts.fts,
      graph: !!opts.graph,
      docStore: !!opts.docStore,
    },
    enable: {
      fts: enable.fts !== false,
      graph: enable.graph !== false,
      stats: enable.stats !== false,
      recordManager: enable.recordManager !== false,
    },
  });

  const vectorStore = wantVector ? (opts.vectorStore ?? asm.vectorStore) : undefined;
  if (wantVector && !vectorStore) {
    await asm.close();
    throw new Error('openMemoryStore: postgres assembly produced no vector store');
  }

  let hotDbPath: string | undefined;
  if (opts.audit) {
    try {
      hotDbPath = pathFor(opts.dir, opts.hotDbPath, STORAGE.hotDbFile);
    } catch (e) {
      await asm.close();
      throw e;
    }
    setAuditSink(createSqliteAuditSink({ dbPath: hotDbPath }).sink);
  }

  let closing: Promise<void> | undefined;
  return {
    vectorStore,
    graph: opts.graph ?? asm.graph,
    fts: opts.fts ?? asm.fts,
    recordManager: asm.recordManager,
    stats: asm.stats ?? new InMemoryMemoryStatsStore(),
    docStore: opts.docStore ?? asm.docStore ?? new InMemoryDocStore<Meta>(),
    needsReindex: asm.needsReindex,
    coldDbPath: undefined,
    hotDbPath,
    close() {
      closing ??= (async () => {
        if (hotDbPath) {
          setAuditSink(() => {});
          closeDatabase(hotDbPath);
        }
        await asm.close();
      })();
      return closing;
    },
  };
}

export async function openMemoryStore(opts: MemoryStoreOptions): Promise<MemoryStore> {
  if (opts.postgres) return openPostgresStore(opts);
  const enable = opts.enable ?? {};
  const coldDbPath = pathFor(opts.dir, opts.coldDbPath, STORAGE.coldDbFile);

  let vectorStore: VectorStore<Meta> | undefined;
  let needsReindex = false;
  let coldDbInUse = false;
  if (opts.vectorStore) {
    vectorStore = opts.vectorStore;
  } else if (enable.vector !== false) {
    if (!opts.dimensions || opts.dimensions <= 0) {
      throw new Error('openMemoryStore: dimensions is required when no vectorStore is supplied');
    }
    const sqliteVec = new SqliteVectorStore<Meta>({
      dbPath: coldDbPath,
      collection: STORAGE.vectorCollection,
      dimensions: opts.dimensions,
      provider: opts.vectorProvider,
      disableSqliteVec: opts.disableSqliteVec,
    });
    const initResult = await sqliteVec.init();
    needsReindex = initResult.needsReindex;
    vectorStore = sqliteVec;
    coldDbInUse = true;
  }

  // ─── Graph (cold) ──────────────────────────────────────────────────────────
  let graph: GraphStore | undefined;
  if (opts.graph) {
    graph = opts.graph;
  } else if (enable.graph !== false) {
    graph = new SqliteGraphStore(coldDbPath);
    coldDbInUse = true;
  }

  // ─── FTS (cold) ────────────────────────────────────────────────────────────
  let fts: SearchIndex<DocumentInterface<Meta>> | undefined;
  if (opts.fts) {
    fts = opts.fts;
  } else if (enable.fts !== false) {
    fts = new FtsSearchIndex<DocumentInterface<Meta>>({
      schema: defaultDocSchema(),
      dbPath: coldDbPath,
      tokenizer: opts.tokenizer,
    });
    coldDbInUse = true;
  }

  // ─── Record manager (cold) ─────────────────────────────────────────────────
  let recordManager: RecordManager | undefined;
  if (enable.recordManager !== false) {
    recordManager = new SqliteRecordManager({
      dbPath: coldDbPath,
      namespace: STORAGE.recordNamespace,
    });
    coldDbInUse = true;
  }

  // ─── Stats (cold) ──────────────────────────────────────────────────────────
  let stats: MemoryStatsStore;
  if (enable.stats !== false) {
    stats = new SqliteMemoryStatsStore({ dbPath: coldDbPath, namespace: STORAGE.statsNamespace });
    coldDbInUse = true;
  } else {
    stats = new InMemoryMemoryStatsStore();
  }

  let docStore: DocStore<Meta>;
  if (opts.docStore) {
    docStore = opts.docStore;
  } else if (coldDbInUse) {
    docStore = new SqliteDocStore<Meta>({
      dbPath: coldDbPath,
      collection: STORAGE.docCollection,
    });
  } else {
    docStore = new InMemoryDocStore<Meta>();
  }

  // ─── Audit (hot) ──────────────────────────────────────────────────────────
  let hotDbPath: string | undefined;
  if (opts.audit) {
    hotDbPath = pathFor(opts.dir, opts.hotDbPath, STORAGE.hotDbFile);
    const auditSink = createSqliteAuditSink({ dbPath: hotDbPath });
    setAuditSink(auditSink.sink);
  }

  let closed = false;
  return {
    vectorStore,
    graph,
    fts,
    recordManager,
    stats,
    docStore,
    needsReindex,
    coldDbPath,
    hotDbPath,
    close() {
      if (closed) return;
      closed = true;
      closeDatabase(coldDbPath);
      if (hotDbPath) {
        setAuditSink(() => {});
        closeDatabase(hotDbPath);
      }
    },
  };
}
