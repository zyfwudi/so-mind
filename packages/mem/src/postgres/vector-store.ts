import type { EmbedderProviderInfo } from '../rag/embeddings/types.js';
import { BaseVectorStore } from '../rag/vectorstore/base.js';
import { matchesFilter } from '../rag/vectorstore/math.js';
import { PRINCIPALS_METADATA_KEY } from '../principals.js';
import type {
  ScoredVectorRecord,
  VectorRecord,
  VectorSearchOptions,
} from '../rag/vectorstore/types.js';
import { recordAudit } from '../shared/audit.js';
import {
  type PgPoolLike,
  type PgQueryable,
  ensurePgSchema,
  num,
  parseVector,
  pgJson,
  pgText,
  qt,
  quoteIdent,
  toVectorLiteral,
  upsertRows,
  withInitLock,
  withTx,
} from './client.js';

/** pgvector's HNSW index caps the `vector` type at 2000 dimensions. */
const HNSW_MAX_DIMS = 2000;

export interface PgVectorStoreOptions {
  pool: PgPoolLike;
  /** Postgres schema holding the tables. Unqualified when omitted. */
  schema?: string;
  collection: string;
  dimensions: number;
  /** Embedder identity; a change drops + recreates the table (needsReindex). */
  provider?: EmbedderProviderInfo;
  hnsw?: { m?: number; efConstruction?: number };
}

type Meta = Record<string, unknown>;
type Row = {
  id: string;
  content: string;
  metadata: Meta;
  created_at: unknown;
  embedding: string;
  score: number;
};

export class PgVectorStore<M extends Meta = Meta> extends BaseVectorStore<M> {
  readonly dimensions: number;
  private readonly pool: PgPoolLike;
  private readonly schema?: string;
  private readonly collection: string;
  private readonly provider?: EmbedderProviderInfo;
  private readonly hnsw: { m: number; efConstruction: number };
  private readonly tVec: string;
  private readonly tInfo: string;
  private indexed = false;
  private needsReindex = false;
  private initP?: Promise<{ needsReindex: boolean }>;

  constructor(opts: PgVectorStoreOptions) {
    super();
    if (!opts.dimensions || opts.dimensions <= 0) {
      throw new Error('PgVectorStore: dimensions must be a positive integer');
    }
    this.dimensions = opts.dimensions;
    this.pool = opts.pool;
    this.schema = opts.schema;
    this.collection = opts.collection;
    this.provider = opts.provider;
    this.hnsw = { m: opts.hnsw?.m ?? 16, efConstruction: opts.hnsw?.efConstruction ?? 64 };
    this.tVec = qt(opts.schema, `vec_${opts.collection}`);
    this.tInfo = qt(opts.schema, `vec_${opts.collection}_info`);
  }

  /** Idempotent; returns whether the caller must re-embed its corpus. */
  init(): Promise<{ needsReindex: boolean }> {
    this.initP ??= this.doInit();
    return this.initP;
  }

  isDegraded(): boolean {
    return !this.indexed;
  }

  reindexNeeded(): boolean {
    return this.needsReindex;
  }

  private async doInit(): Promise<{ needsReindex: boolean }> {
    await withInitLock(this.pool, async (q) => {
      try {
        await q.query('CREATE EXTENSION IF NOT EXISTS vector');
      } catch (e) {
        throw new Error(
          `PgVectorStore: cannot enable the pgvector extension (${(e as Error).message}). ` +
            'Install pgvector on the server and grant CREATE on the database, or pre-create the extension.',
        );
      }
      await ensurePgSchema(q, this.schema);
      await q.query(
        `CREATE TABLE IF NOT EXISTS ${this.tInfo} (key text PRIMARY KEY, value text NOT NULL)`,
      );
      this.needsReindex = await this.reconcileProvider(q);
      await this.ensureTable(q);
    });
    recordAudit('rag_vectorstore_init', this.collection, 'system', {
      backend: 'pgvector',
      degraded: !this.indexed,
      needsReindex: this.needsReindex,
      dimensions: this.dimensions,
    });
    return { needsReindex: this.needsReindex };
  }

  /** Mirrors SqliteVectorStore: a provider/model/dim change resets the vectors. */
  private async reconcileProvider(q: PgQueryable): Promise<boolean> {
    const { rows } = await q.query<{ key: string; value: string }>(
      `SELECT key, value FROM ${this.tInfo}`,
    );
    const info = new Map(rows.map((r) => [r.key, r.value]));
    const persistedDim = info.has('dimensions') ? Number(info.get('dimensions')) : undefined;
    const next = {
      provider: this.provider?.provider ?? 'unknown',
      model: this.provider?.model ?? 'unknown',
      dimensions: this.provider?.dimensions ?? this.dimensions,
    };
    let changed = false;
    if (persistedDim !== undefined) {
      if (this.provider) {
        changed =
          info.get('provider') !== next.provider ||
          info.get('model') !== next.model ||
          persistedDim !== next.dimensions;
      } else if (persistedDim !== this.dimensions) {
        // No identity to justify wiping a shared remote table — refuse instead.
        throw new Error(
          `PgVectorStore: table was built for ${persistedDim} dims but ${this.dimensions} requested; ` +
            'pass `vectorProvider` to opt into a reset, or use a different collection.',
        );
      }
    }
    if (changed) await q.query(`DROP TABLE IF EXISTS ${this.tVec}`);
    if (persistedDim === undefined || changed) {
      await upsertRows(
        q,
        this.tInfo,
        [{ name: 'key' }, { name: 'value' }],
        Object.entries(next).map(([k, v]) => [k, String(v)]),
        'key',
      );
    }
    return changed;
  }
  private async ensureTable(q: PgQueryable): Promise<void> {
    await q.query(
      `CREATE TABLE IF NOT EXISTS ${this.tVec} (
         id text PRIMARY KEY,
         embedding vector(${this.dimensions}) NOT NULL,
         content text NOT NULL,
         metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
         created_at bigint NOT NULL
       )`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`vec_${this.collection}_meta_gin`)}
         ON ${this.tVec} USING gin (metadata jsonb_path_ops)`,
    );
    // `jsonb_path_ops` serves `@>` only; the principals pre-filter uses the
    // key-existence operator `?|`, which needs the default `jsonb_ops` class.
    // Index just that subtree so the extra GIN stays small.
    await q.query(
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`vec_${this.collection}_principals_gin`)}
         ON ${this.tVec} USING gin ((metadata -> '${PRINCIPALS_METADATA_KEY}'))`,
    );
    if (this.dimensions > HNSW_MAX_DIMS) {
      this.indexed = false; // exact scan only — pgvector HNSW stops at 2000 dims
      return;
    }
    await q.query(
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`vec_${this.collection}_hnsw`)}
         ON ${this.tVec} USING hnsw (embedding vector_cosine_ops)
         WITH (m = ${this.hnsw.m | 0}, ef_construction = ${this.hnsw.efConstruction | 0})`,
    );
    this.indexed = true;
  }

  async addVectors(records: VectorRecord<M>[]): Promise<void> {
    await this.init();
    if (records.length === 0) return;
    for (const r of records) this.assertDim(r.vector, 'addVectors');
    const now = Date.now();
    const rows = records.map((r) => [
      pgText(r.id),
      toVectorLiteral(r.vector),
      pgText(r.content),
      pgJson(r.metadata ?? {}),
      r.createdAt ?? now,
    ]);
    await withTx(this.pool, (q) =>
      upsertRows(
        q,
        this.tVec,
        [
          { name: 'id' },
          { name: 'embedding', expr: (p) => `${p}::vector` },
          { name: 'content' },
          { name: 'metadata', expr: (p) => `${p}::jsonb` },
          { name: 'created_at' },
        ],
        rows,
      ),
    );
    recordAudit('rag_add_vectors', this.collection, 'system', { count: records.length });
  }

  async similaritySearch(
    query: Float32Array,
    opts: VectorSearchOptions = {},
  ): Promise<ScoredVectorRecord<M>[]> {
    await this.init();
    this.assertDim(query, 'similaritySearch');
    const k = opts.k ?? 4;
    const filter = opts.filter;

    // Push plain-equality filters into SQL via jsonb containment (GIN-backed);
    // matchesFilter below stays authoritative for everything else (function
    // filters, nested values), so semantics match the local stores exactly.
    let contains: Meta | undefined;
    if (filter && typeof filter !== 'function') {
      const entries = Object.entries(filter);
      if (
        entries.length > 0 &&
        entries.every(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      ) {
        contains = Object.fromEntries(entries);
      }
    }
    const needsPostFilter = typeof filter === 'function' || (filter !== undefined && !contains);
    // Principals are pushed into SQL, so unlike the post-filter above they do not
    // shrink the candidate set after LIMIT. pgvector's HNSW applies WHERE after
    // the index scan, though, so a selective predicate can still return fewer
    // than `k` rows; over-fetch to leave headroom for that.
    const wanted = opts.principals;
    const limit = needsPostFilter || wanted !== undefined ? Math.max(k * 4, 50) : k;

    const params: unknown[] = [toVectorLiteral(query)];
    const conds: string[] = [];
    if (contains) {
      params.push(pgJson(contains));
      conds.push(`metadata @> $${params.length}::jsonb`);
    }
    if (wanted !== undefined) {
      // Key absent → legacy row, not filtered. Key present → must share a label.
      // A non-array value fails closed (jsonb_typeof guard), matching
      // `passesPrincipals`. An empty `wanted` array matches no labelled row.
      params.push(wanted.map(pgText));
      const p = `metadata -> '${PRINCIPALS_METADATA_KEY}'`;
      conds.push(
        `(NOT (metadata ? '${PRINCIPALS_METADATA_KEY}')` +
          ` OR (jsonb_typeof(${p}) = 'array' AND (${p}) ?| $${params.length}::text[]))`,
      );
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(limit);
    const { rows } = await this.pool.query<Row>(
      `SELECT id, content, metadata, created_at, embedding::text AS embedding,
              1 - (embedding <=> $1::vector) AS score
         FROM ${this.tVec} ${where}
        ORDER BY embedding <=> $1::vector
        LIMIT $${params.length}`,
      params,
    );

    const out: ScoredVectorRecord<M>[] = [];
    for (const r of rows) {
      const record: VectorRecord<M> = {
        id: r.id,
        vector: parseVector(r.embedding),
        content: r.content,
        metadata: r.metadata as M,
        createdAt: num(r.created_at),
      };
      if (!matchesFilter(record, filter)) continue;
      const score = Number(r.score);
      if (opts.minScore !== undefined && score < opts.minScore) continue;
      out.push({ record, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, k);
  }

  async delete(ids: string[]): Promise<void> {
    await this.init();
    if (ids.length === 0) return;
    await this.pool.query(`DELETE FROM ${this.tVec} WHERE id = ANY($1::text[])`, [ids.map(pgText)]);
    recordAudit('rag_delete_vectors', this.collection, 'system', { count: ids.length });
  }

  async count(): Promise<number> {
    await this.init();
    const { rows } = await this.pool.query<{ c: unknown }>(
      `SELECT count(*) AS c FROM ${this.tVec}`,
    );
    return num(rows[0]?.c ?? 0);
  }

  close(): void {
    /* the pool is owned by the facade */
  }
}
