import type { DocumentInterface } from '../rag/types.js';
import type { RecordManager } from '../rag/indexing/record-manager.js';
import type { SourceRecord } from '../rag/indexing/types.js';
import type { DocStore } from '../rag/retriever/docstore.js';
import type { MemoryStats, MemoryStatsStore } from '../rag/retriever/memory-ranker.js';
import {
  type PgPoolLike,
  ensurePgSchema,
  num,
  pgJson,
  pgText,
  qt,
  quoteIdent,
  upsertRows,
  withInitLock,
  withTx,
} from './client.js';

type Meta = Record<string, unknown>;

function assertName(kind: string, v: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) throw new Error(`${kind}: invalid name '${v}'`);
}

/** Shared lazy-`CREATE TABLE IF NOT EXISTS` plumbing. */
abstract class PgTable {
  private initP?: Promise<void>;
  constructor(
    protected readonly pool: PgPoolLike,
    protected readonly schema: string | undefined,
  ) {}
  protected abstract ddl(): string[];
  protected ready(): Promise<void> {
    this.initP ??= withInitLock(this.pool, async (q) => {
      await ensurePgSchema(q, this.schema);
      for (const stmt of this.ddl()) await q.query(stmt);
    });
    return this.initP;
  }
  close(): void {
    /* the pool is owned by the facade */
  }
}

export interface PgDocStoreOptions {
  pool: PgPoolLike;
  schema?: string;
  collection?: string;
}

export class PgDocStore<M extends Meta = Meta> extends PgTable implements DocStore<M> {
  private readonly t: string;
  private readonly name: string;

  constructor(opts: PgDocStoreOptions) {
    super(opts.pool, opts.schema);
    const collection = opts.collection ?? 'main';
    assertName('PgDocStore', collection);
    this.name = `docs_${collection}`;
    this.t = qt(opts.schema, this.name);
  }

  protected ddl(): string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${this.t} (
         id text PRIMARY KEY,
         doc jsonb NOT NULL,
         session_id text GENERATED ALWAYS AS (doc->'metadata'->>'sessionId') STORED
       )`,
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_session`)} ON ${this.t}(session_id)`,
    ];
  }

  async get(id: string): Promise<DocumentInterface<M> | undefined> {
    await this.ready();
    const { rows } = await this.pool.query<{ doc: DocumentInterface<M> }>(
      `SELECT doc FROM ${this.t} WHERE id = $1`,
      [id],
    );
    return rows[0]?.doc;
  }

  async mget(ids: string[]): Promise<Array<DocumentInterface<M> | undefined>> {
    if (ids.length === 0) return [];
    await this.ready();
    const { rows } = await this.pool.query<{ id: string; doc: DocumentInterface<M> }>(
      `SELECT id, doc FROM ${this.t} WHERE id = ANY($1::text[])`,
      [ids],
    );
    // Positional contract: Memory.expandHits relies on input order + undefined misses.
    const found = new Map(rows.map((r) => [r.id, r.doc]));
    return ids.map((id) => found.get(id));
  }

  async set(id: string, doc: DocumentInterface<M>): Promise<void> {
    await this.mset([[id, doc]]);
  }

  async mset(entries: Array<[string, DocumentInterface<M>]>): Promise<void> {
    await this.ready();
    if (entries.length === 0) return;
    const rows = entries.map(([id, doc]) => [pgText(id), pgJson(doc)]);
    await withTx(this.pool, (q) =>
      upsertRows(q, this.t, [{ name: 'id' }, { name: 'doc', expr: (p) => `${p}::jsonb` }], rows),
    );
  }

  async delete(ids: string[]): Promise<void> {
    await this.ready();
    if (ids.length === 0) return;
    await this.pool.query(`DELETE FROM ${this.t} WHERE id = ANY($1::text[])`, [ids.map(pgText)]);
  }

  async count(): Promise<number> {
    await this.ready();
    const { rows } = await this.pool.query<{ c: unknown }>(`SELECT count(*) AS c FROM ${this.t}`);
    return num(rows[0]?.c ?? 0);
  }

  async *listAll(): AsyncIterable<[string, DocumentInterface<M>]> {
    await this.ready();
    // Keyset pagination: streams without holding a cursor/connection open.
    let after = '';
    for (;;) {
      const { rows } = await this.pool.query<{ id: string; doc: DocumentInterface<M> }>(
        `SELECT id, doc FROM ${this.t} WHERE id > $1 ORDER BY id LIMIT 500`,
        [after],
      );
      if (rows.length === 0) return;
      for (const r of rows) yield [r.id, r.doc];
      after = rows[rows.length - 1].id;
    }
  }

  async listBySession(sessionId: string): Promise<Array<DocumentInterface<M>>> {
    await this.ready();
    const { rows } = await this.pool.query<{ doc: DocumentInterface<M> }>(
      `SELECT doc FROM ${this.t} WHERE session_id = $1`,
      [sessionId],
    );
    return rows.map((r) => r.doc);
  }
}

export interface PgRecordManagerOptions {
  pool: PgPoolLike;
  schema?: string;
  namespace: string;
}

export class PgRecordManager extends PgTable implements RecordManager {
  private readonly t: string;
  private readonly name: string;

  constructor(opts: PgRecordManagerOptions) {
    super(opts.pool, opts.schema);
    assertName('PgRecordManager', opts.namespace);
    this.name = `rag_records_${opts.namespace}`;
    this.t = qt(opts.schema, this.name);
  }

  protected ddl(): string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${this.t} (
         source_id text PRIMARY KEY, vector_id text NOT NULL, content_hash text NOT NULL,
         group_id text, updated_at bigint NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_group`)} ON ${this.t}(group_id)`,
    ];
  }

  async exists(sourceId: string): Promise<boolean> {
    return (await this.get(sourceId)) !== null;
  }

  async get(sourceId: string): Promise<SourceRecord | null> {
    await this.ready();
    const { rows } = await this.pool.query<{
      source_id: string;
      vector_id: string;
      content_hash: string;
      group_id: string | null;
      updated_at: unknown;
    }>(
      `SELECT source_id, vector_id, content_hash, group_id, updated_at FROM ${this.t} WHERE source_id = $1`,
      [sourceId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      sourceId: r.source_id,
      vectorId: r.vector_id,
      contentHash: r.content_hash,
      groupId: r.group_id ?? undefined,
      updatedAt: num(r.updated_at),
    };
  }

  async upsert(record: SourceRecord): Promise<void> {
    await this.upsertMany([record]);
  }

  async upsertMany(records: SourceRecord[]): Promise<void> {
    await this.ready();
    if (records.length === 0) return;
    await withTx(this.pool, (q) =>
      upsertRows(
        q,
        this.t,
        [
          { name: 'source_id' },
          { name: 'vector_id' },
          { name: 'content_hash' },
          { name: 'group_id' },
          { name: 'updated_at' },
        ],
        records.map((r) => [
          pgText(r.sourceId),
          pgText(r.vectorId),
          r.contentHash,
          r.groupId ?? null,
          r.updatedAt,
        ]),
        'source_id',
      ),
    );
  }

  async listKeys(
    opts: { groupId?: string; updatedBefore?: number; updatedAfter?: number } = {},
  ): Promise<string[]> {
    await this.ready();
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.groupId !== undefined) where.push(`group_id = $${params.push(opts.groupId)}`);
    if (opts.updatedBefore !== undefined)
      where.push(`updated_at < $${params.push(opts.updatedBefore)}`);
    if (opts.updatedAfter !== undefined)
      where.push(`updated_at > $${params.push(opts.updatedAfter)}`);
    const { rows } = await this.pool.query<{ source_id: string }>(
      `SELECT source_id FROM ${this.t}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`,
      params,
    );
    return rows.map((r) => r.source_id);
  }

  async delete(sourceIds: string[]): Promise<void> {
    await this.ready();
    if (sourceIds.length === 0) return;
    await this.pool.query(`DELETE FROM ${this.t} WHERE source_id = ANY($1::text[])`, [
      sourceIds.map(pgText),
    ]);
  }
}

export interface PgStatsStoreOptions {
  pool: PgPoolLike;
  schema?: string;
  namespace?: string;
}

export class PgMemoryStatsStore extends PgTable implements MemoryStatsStore {
  private readonly t: string;

  constructor(opts: PgStatsStoreOptions) {
    super(opts.pool, opts.schema);
    const ns = opts.namespace ?? 'default';
    assertName('PgMemoryStatsStore', ns);
    this.t = qt(opts.schema, `mem_stats_${ns}`);
  }

  protected ddl(): string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${this.t} (
         id text PRIMARY KEY, created_at bigint, last_accessed_at bigint,
         access_count integer NOT NULL DEFAULT 0, salience double precision)`,
    ];
  }

  private static toStats(r: Record<string, unknown>): MemoryStats {
    const out: MemoryStats = { accessCount: num(r.access_count) };
    if (r.created_at !== null) out.createdAt = num(r.created_at);
    if (r.last_accessed_at !== null) out.lastAccessedAt = num(r.last_accessed_at);
    if (r.salience !== null) out.salience = Number(r.salience);
    return out;
  }

  async get(id: string): Promise<MemoryStats | undefined> {
    return (await this.mget([id]))[0];
  }

  async mget(ids: string[]): Promise<Array<MemoryStats | undefined>> {
    if (ids.length === 0) return [];
    await this.ready();
    const { rows } = await this.pool.query<Record<string, unknown>>(
      `SELECT id, created_at, last_accessed_at, access_count, salience FROM ${this.t} WHERE id = ANY($1::text[])`,
      [ids],
    );
    const found = new Map(rows.map((r) => [r.id as string, PgMemoryStatsStore.toStats(r)]));
    return ids.map((id) => found.get(id));
  }

  async recordAccess(id: string, at: number): Promise<void> {
    await this.ready();
    await this.pool.query(
      `INSERT INTO ${this.t}(id, created_at, last_accessed_at, access_count, salience)
       VALUES ($1, $2, $2, 1, NULL)
       ON CONFLICT (id) DO UPDATE SET
         created_at = COALESCE(${this.t}.created_at, EXCLUDED.created_at),
         last_accessed_at = EXCLUDED.last_accessed_at,
         access_count = ${this.t}.access_count + 1`,
      [id, at],
    );
  }

  /** Set createdAt / salience without touching access counters (single atomic upsert). */
  async seed(id: string, stats: Partial<MemoryStats>): Promise<void> {
    await this.ready();
    await this.pool.query(
      `INSERT INTO ${this.t}(id, created_at, last_accessed_at, access_count, salience)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         created_at = COALESCE(EXCLUDED.created_at, ${this.t}.created_at),
         last_accessed_at = COALESCE(${this.t}.last_accessed_at, EXCLUDED.last_accessed_at),
         access_count = COALESCE(NULLIF(${this.t}.access_count, 0), EXCLUDED.access_count),
         salience = COALESCE(EXCLUDED.salience, ${this.t}.salience)`,
      [
        id,
        stats.createdAt ?? null,
        stats.lastAccessedAt ?? null,
        stats.accessCount ?? 0,
        stats.salience ?? null,
      ],
    );
  }

  async delete(ids: string[]): Promise<void> {
    await this.ready();
    if (ids.length === 0) return;
    await this.pool.query(`DELETE FROM ${this.t} WHERE id = ANY($1::text[])`, [ids.map(pgText)]);
  }

  async count(): Promise<number> {
    await this.ready();
    const { rows } = await this.pool.query<{ c: unknown }>(`SELECT count(*) AS c FROM ${this.t}`);
    return num(rows[0]?.c ?? 0);
  }
}
