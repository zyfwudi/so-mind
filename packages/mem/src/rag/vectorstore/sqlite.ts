import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { recordAudit } from '../../shared/audit.js';
import { PRINCIPALS_METADATA_KEY, passesPrincipals } from '../../principals.js';
import { openDatabase, type SqliteDatabase } from '../../shared/sqlite-driver.js';
import { configureConnection } from '../../shared/sqlite-store.js';
import type { EmbedderProviderInfo } from '../embeddings/types.js';
import { BaseVectorStore } from './base.js';
import { bufferToFloat32, float32ToBuffer } from './codec.js';
import { makeCosineScorer, matchesFilter } from './math.js';
import { loadSqliteVec, type SqliteVecDriver } from './sqlite-vec-driver.js';
import type { ScoredVectorRecord, VectorRecord, VectorSearchOptions } from './types.js';

const SQLITE_VEC_MAX_KNN_K = 4096;

export interface SqliteVectorStoreOptions {
  dbPath: string;
  collection: string;
  dimensions: number;
  provider?: EmbedderProviderInfo;
  disableSqliteVec?: boolean;
}

export interface SqliteVectorStoreInitResult {
  backend: 'sqlite-vec' | 'blob-fallback';
  degraded: boolean;
  reason?: string;
  needsReindex: boolean;
}

interface MetaRow {
  provider: string;
  model: string;
  dimensions: number;
}

/** Backend-agnostic row shape used when copying vectors during a migration. */
interface RawVectorRow {
  id: string;
  vector: Uint8Array;
  content: string;
  metadata: string;
  createdAt: number;
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}
export class SqliteVectorStore<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends BaseVectorStore<M> {
  readonly dimensions: number;
  private readonly dbPath: string;
  private readonly collection: string;
  private readonly db: SqliteDatabase;
  private readonly tVec: string;
  private readonly tMeta: string;
  private readonly tInfo: string;
  private backend: 'sqlite-vec' | 'blob-fallback' = 'blob-fallback';
  private degraded = true;
  private reason: string | undefined;
  private vecDriver: SqliteVecDriver | null = null;
  private initialized = false;
  private needsReindex = false;
  private readonly disableSqliteVec: boolean;
  private readonly providerInfo: EmbedderProviderInfo | undefined;

  constructor(opts: SqliteVectorStoreOptions) {
    super();
    if (!opts.dimensions || opts.dimensions <= 0) {
      throw new Error('SqliteVectorStore: dimensions must be a positive integer');
    }
    this.dimensions = opts.dimensions;
    this.collection = opts.collection;
    this.providerInfo = opts.provider;
    this.disableSqliteVec = opts.disableSqliteVec ?? false;

    this.dbPath = resolve(opts.dbPath);
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const { db } = openDatabase(this.dbPath);
    this.db = db;
    configureConnection(this.db);

    this.tVec = quoteIdent(`vec_${this.collection}`);
    this.tMeta = quoteIdent(`vec_${this.collection}_meta`);
    this.tInfo = quoteIdent(`vec_${this.collection}_catalog`);
  }

  async init(): Promise<SqliteVectorStoreInitResult> {
    if (this.initialized) {
      return {
        backend: this.backend,
        degraded: this.degraded,
        reason: this.reason,
        needsReindex: this.needsReindex,
      };
    }

    if (!this.disableSqliteVec) {
      this.vecDriver = await loadSqliteVec(this.db);
      if (this.vecDriver.status === 'ready') {
        this.backend = 'sqlite-vec';
        this.degraded = false;
      } else {
        this.reason = this.vecDriver.reason;
      }
    } else {
      this.reason = 'sqlite-vec disabled by option';
    }

    this.migrateLegacyInfoTable();
    this.ensureInfoTable();

    // A persisted table of the other shape can't be reused as-is: `CREATE
    // VIRTUAL TABLE IF NOT EXISTS` no-ops over a plain table (and vice-versa),
    // leaving MATCH/column queries to fail at query time. This shows up when a
    // DB was written under blob-fallback (extension unavailable) and is
    // reopened once sqlite-vec loads — the common install-then-restart path.
    // Migrate the rows across in place (vectors are already computed, so this
    // never needs re-embedding) rather than dropping, which would silently
    // discard the corpus.
    // Reads rows out of a stale cross-backend table and drops it; on a
    // dimension mismatch it returns no rows so the caller re-embeds instead.
    const migration = this.migrateBackend();

    this.needsReindex = migration?.incompatible === true || this.checkProviderChange();

    if (this.backend === 'sqlite-vec') {
      this.ensureVecTable();
    } else {
      this.ensureBlobTable();
    }
    // Only restore when the provider identity still matches: a provider change
    // drops the tables (checkProviderChange) precisely because the copied rows
    // belong to the old embedder.
    if (migration && !migration.incompatible && !this.needsReindex) {
      this.restoreMigratedRows(migration.rows);
    }

    this.initialized = true;
    recordAudit('rag_vectorstore_init', this.collection, 'system', {
      backend: this.backend,
      degraded: this.degraded,
      reason: this.reason,
      needsReindex: this.needsReindex,
      dimensions: this.dimensions,
    });
    return {
      backend: this.backend,
      degraded: this.degraded,
      reason: this.reason,
      needsReindex: this.needsReindex,
    };
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  getBackend(): 'sqlite-vec' | 'blob-fallback' {
    return this.backend;
  }

  /** Whether re-embedding is needed because the persisted provider/model/dim changed. */
  reindexNeeded(): boolean {
    return this.needsReindex;
  }

  async addVectors(records: VectorRecord<M>[]): Promise<void> {
    this.assertInit();
    if (records.length === 0) return;
    for (const r of records) {
      this.assertDim(r.vector, 'addVectors');
    }
    const now = Date.now();
    if (this.backend === 'sqlite-vec') {
      const delVec = this.db.prepare(`DELETE FROM ${this.tVec} WHERE id = ?`);
      const delMeta = this.db.prepare(`DELETE FROM ${this.tMeta} WHERE id = ?`);
      const insVec = this.db.prepare(`INSERT INTO ${this.tVec}(id, embedding) VALUES (?, ?)`);
      const insMeta = this.db.prepare(
        `INSERT INTO ${this.tMeta}(id, content, metadata, created_at) VALUES (?, ?, ?, ?)`,
      );
      const tx = this.db.transaction(() => {
        for (const r of records) {
          delVec.run(r.id);
          delMeta.run(r.id);
          insVec.run(r.id, float32ToBuffer(r.vector));
          insMeta.run(r.id, r.content, JSON.stringify(r.metadata ?? {}), r.createdAt ?? now);
        }
      });
      tx();
    } else {
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO ${this.tVec}(id, vector, dim, content, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const tx = this.db.transaction(() => {
        for (const r of records) {
          stmt.run(
            r.id,
            float32ToBuffer(r.vector),
            this.dimensions,
            r.content,
            JSON.stringify(r.metadata ?? {}),
            r.createdAt ?? now,
          );
        }
      });
      tx();
    }
    recordAudit('rag_add_vectors', this.collection, 'system', { count: records.length });
  }

  async similaritySearch(
    query: Float32Array,
    opts: VectorSearchOptions = {},
  ): Promise<ScoredVectorRecord<M>[]> {
    this.assertInit();
    this.assertDim(query, 'similaritySearch');
    const k = opts.k ?? 4;
    const scoreOf = makeCosineScorer(query);

    if (this.backend === 'sqlite-vec') {
      // Fast path: take the nearest window and drop unreadable rows afterwards. A crowd
      // of unreadable neighbours can fill the window, so when that leaves it short we
      // rerun once with `principals` pushed into the KNN itself (vec0 accepts
      // `id IN (subquery)` as a constraint): exact, but it materializes the readable
      // id set per query (~50x slower at 20k rows when most rows are readable), hence
      // only as the fallback.
      // A caller `filter` cannot be expressed in SQL; when it leaves the window short
      // we widen it (doubling) until k rows pass, the table is exhausted, or vec0's
      // hard KNN cap is hit.
      const acl = this.principalsSql(opts.principals);
      const select =
        `SELECT v.id AS id, v.distance AS distance, m.content AS content, m.metadata AS metadata, m.created_at AS created_at, v.embedding AS embedding
         FROM ${this.tVec} v JOIN ${this.tMeta} m ON v.id = m.id
         WHERE v.embedding MATCH ? AND k = ?`;
      const plainStmt = this.db.prepare(`${select} ORDER BY v.distance`);
      const aclStmt = acl.where
        ? this.db.prepare(
            `${select} AND v.id IN (SELECT id FROM ${this.tMeta} WHERE ${acl.where}) ORDER BY v.distance`,
          )
        : undefined;
      let prefilter = false;
      const queryBuf = float32ToBuffer(query);
      let limit = Math.min(Math.max(k * 4, 50), SQLITE_VEC_MAX_KNN_K);
      for (;;) {
        const rows = (prefilter && aclStmt
          ? aclStmt.all(queryBuf, limit, ...acl.params)
          : plainStmt.all(queryBuf, limit)) as Array<{
          id: string;
          distance: number;
          content: string;
          metadata: string;
          created_at: number;
          embedding: Uint8Array;
        }>;
        const scored: ScoredVectorRecord<M>[] = [];
        let droppedByFilter = false;
        let droppedByAcl = false;
        for (const row of rows) {
          const metadata = JSON.parse(row.metadata) as M;
          // Metadata-only check first: skips decoding the vector for unreadable rows.
          if (!passesPrincipals(metadata, opts.principals)) {
            droppedByAcl = true;
            continue;
          }
          const record: VectorRecord<M> = {
            id: row.id,
            vector: bufferToFloat32(row.embedding),
            content: row.content,
            metadata,
            createdAt: row.created_at,
          };
          if (!matchesFilter(record, opts.filter)) {
            droppedByFilter = true;
            continue;
          }
          // sqlite-vec returns L2 distance by default for vec0 — convert to a
          // cosine similarity using the actual vectors so the API stays uniform.
          const score = scoreOf(record.vector);
          if (opts.minScore !== undefined && score < opts.minScore) continue;
          scored.push({ record, score });
          if (scored.length >= k) break;
        }
        const windowFull = rows.length >= limit;
        if (scored.length < k && windowFull) {
          // Unreadable neighbours crowded the window: redo it among readable rows only.
          if (droppedByAcl && !prefilter && aclStmt) {
            prefilter = true;
            continue;
          }
          if (droppedByFilter && limit < SQLITE_VEC_MAX_KNN_K) {
            limit = Math.min(limit * 2, SQLITE_VEC_MAX_KNN_K);
            continue;
          }
        }
        // Re-sort by cosine since filter may have skipped distance-ordered items.
        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, k);
      }
    }

    // BLOB fallback: scan all rows.
    const rows = this.db
      .prepare(`SELECT id, vector, content, metadata, created_at FROM ${this.tVec}`)
      .all() as Array<{
      id: string;
      vector: Uint8Array;
      content: string;
      metadata: string;
      created_at: number;
    }>;
    const scored: ScoredVectorRecord<M>[] = [];
    for (const row of rows) {
      const record: VectorRecord<M> = {
        id: row.id,
        vector: bufferToFloat32(row.vector),
        content: row.content,
        metadata: JSON.parse(row.metadata) as M,
        createdAt: row.created_at,
      };
      if (!matchesFilter(record, opts.filter)) continue;
      if (!passesPrincipals(record.metadata, opts.principals)) continue;
      const score = scoreOf(record.vector);
      if (opts.minScore !== undefined && score < opts.minScore) continue;
      scored.push({ record, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, k);
  }

  /**
   * SQL form of `passesPrincipals` over the meta table's `metadata` column: key
   * absent → legacy row, kept; present → must be an array sharing a label with
   * `wanted` (a non-array fails closed; `json_each` over a scalar would yield it).
   */
  private principalsSql(wanted: readonly string[] | undefined): { where: string; params: string[] } {
    if (wanted === undefined) return { where: '', params: [] };
    const path = `$.${PRINCIPALS_METADATA_KEY}`;
    const member =
      wanted.length === 0
        ? '0'
        : `EXISTS (SELECT 1 FROM json_each(metadata, '${path}') WHERE value IN (${wanted.map(() => '?').join(', ')}))`;
    return {
      where:
        `(json_type(metadata, '${path}') IS NULL` +
        ` OR (json_type(metadata, '${path}') = 'array' AND ${member}))`,
      params: [...wanted],
    };
  }

  async delete(ids: string[]): Promise<void> {
    this.assertInit();
    if (ids.length === 0) return;
    if (this.backend === 'sqlite-vec') {
      const delVec = this.db.prepare(`DELETE FROM ${this.tVec} WHERE id = ?`);
      const delMeta = this.db.prepare(`DELETE FROM ${this.tMeta} WHERE id = ?`);
      const tx = this.db.transaction(() => {
        for (const id of ids) {
          delVec.run(id);
          delMeta.run(id);
        }
      });
      tx();
    } else {
      const stmt = this.db.prepare(`DELETE FROM ${this.tVec} WHERE id = ?`);
      const tx = this.db.transaction(() => {
        for (const id of ids) stmt.run(id);
      });
      tx();
    }
    recordAudit('rag_delete_vectors', this.collection, 'system', { count: ids.length });
  }

  async count(): Promise<number> {
    this.assertInit();
    const table = this.backend === 'sqlite-vec' ? this.tMeta : this.tVec;
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
    return Number(row.c ?? 0);
  }

  close(): void {
    /* Driver pool is shared; explicit close happens at app level. */
  }

  private assertInit(): void {
    if (!this.initialized) {
      throw new Error('SqliteVectorStore: call init() before use');
    }
  }

  private ensureInfoTable(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${this.tInfo}(
         key TEXT PRIMARY KEY NOT NULL,
         value TEXT NOT NULL
       )`,
    );
  }

  /**
   * Rename a legacy `vec_{c}_info` catalog to `_catalog` before the vec0 vtab
   * is created. Older builds stored the provider/model/dim catalog under
   * `vec_{c}_info`; vec0 uses that exact name for a shadow table, so on a DB
   * written before the extension could load the two would collide. Runs before
   * {@link ensureInfoTable} so its CREATE-if-not-exists sees the renamed table
   * and preserves the persisted provider identity.
   */
  private migrateLegacyInfoTable(): void {
    const legacy = `vec_${this.collection}_info`;
    if (!this.tableExists(legacy) || this.tableExists(this.rawInfoName)) return;
    this.db.exec(`ALTER TABLE ${quoteIdent(legacy)} RENAME TO ${this.tInfo}`);
  }

  /** Unquoted catalog name — for `sqlite_master` lookups. */
  private get rawInfoName(): string {
    return `vec_${this.collection}_catalog`;
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM sqlite_master WHERE name = ? AND type IN ('table','view')`)
      .get(name);
    return row !== undefined;
  }

  /**
   * The data-table backend actually persisted on disk, or null when no data
   * table exists yet. Read from `sqlite_master` rather than the catalog so a
   * table left over from a blob-fallback era (before the extension could load)
   * is detected even though the catalog never recorded the switch.
   */
  private storedBackend(): 'sqlite-vec' | 'blob-fallback' | null {
    const row = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE name = ? AND type = 'table'`)
      .get(`vec_${this.collection}`) as { sql: string } | undefined;
    if (!row) return null;
    return /using\s+vec0/i.test(row.sql) ? 'sqlite-vec' : 'blob-fallback';
  }

  /**
   * When the on-disk table was written by the other backend — the common
   * install-then-restart case where the sqlite-vec extension becomes loadable
   * (blob → vec0) or stops loading (vec0 → blob) — read the rows out and drop
   * the stale table so `ensure*` can rebuild the right shape.
   *
   * Rows are returned verbatim: both backends store a float32 vector as a BLOB,
   * so the caller copies them into the new table with no re-embedding. Returns
   * `null` when no migration is needed, or `{ rows: [], incompatible: true }`
   * when a blob row's byte length disagrees with the configured dimensions —
   * copying that into a FLOAT[dim] column would corrupt every score, so the
   * caller must re-embed instead.
   */
  private migrateBackend(): { rows: RawVectorRow[]; incompatible: boolean } | null {
    const stored = this.storedBackend();
    if (stored === null || stored === this.backend) return null;

    const rows = stored === 'blob-fallback' ? this.readBlobRows() : this.readVecRows();
    const incompatible = rows.some((r) => r.vector.byteLength !== this.dimensions * 4);

    this.db.exec(`DROP TABLE IF EXISTS ${this.tVec}`);
    this.db.exec(`DROP TABLE IF EXISTS ${this.tMeta}`);
    return { rows: incompatible ? [] : rows, incompatible };
  }

  /** Copy migrated rows into the freshly created active table. */
  private restoreMigratedRows(rows: RawVectorRow[]): void {
    if (rows.length === 0) return;
    const tx = this.db.transaction(() => {
      if (this.backend === 'sqlite-vec') {
        const insV = this.db.prepare(`INSERT INTO ${this.tVec}(id, embedding) VALUES (?, ?)`);
        const insM = this.db.prepare(
          `INSERT INTO ${this.tMeta}(id, content, metadata, created_at) VALUES (?, ?, ?, ?)`,
        );
        for (const r of rows) {
          insV.run(r.id, r.vector);
          insM.run(r.id, r.content, r.metadata, r.createdAt);
        }
      } else {
        const ins = this.db.prepare(
          `INSERT INTO ${this.tVec}(id, vector, dim, content, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const r of rows) {
          ins.run(r.id, r.vector, this.dimensions, r.content, r.metadata, r.createdAt);
        }
      }
    });
    tx();
  }

  /** Raw rows read back in a backend-agnostic shape for {@link migrateBackend}. */
  private readBlobRows(): RawVectorRow[] {
    const rows = this.db
      .prepare(`SELECT id, vector, content, metadata, created_at FROM ${this.tVec}`)
      .all() as Array<{
      id: string;
      vector: Uint8Array;
      content: string;
      metadata: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      vector: r.vector,
      content: r.content,
      metadata: r.metadata,
      createdAt: r.created_at,
    }));
  }

  private readVecRows(): RawVectorRow[] {
    const rows = this.db
      .prepare(
        `SELECT v.id AS id, v.embedding AS vector, m.content AS content,
                m.metadata AS metadata, m.created_at AS created_at
         FROM ${this.tVec} v JOIN ${this.tMeta} m ON v.id = m.id`,
      )
      .all() as Array<{
      id: string;
      vector: Uint8Array;
      content: string;
      metadata: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      vector: r.vector,
      content: r.content,
      metadata: r.metadata,
      createdAt: r.created_at,
    }));
  }

  private ensureVecTable(): void {
    this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${this.tVec} USING vec0(
         id TEXT PRIMARY KEY,
         embedding FLOAT[${this.dimensions}]
       )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${this.tMeta}(
         id TEXT PRIMARY KEY NOT NULL,
         content TEXT NOT NULL,
         metadata TEXT NOT NULL,
         created_at INTEGER NOT NULL
       )`,
    );
  }

  private ensureBlobTable(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${this.tVec}(
         id TEXT PRIMARY KEY NOT NULL,
         vector BLOB NOT NULL,
         dim INTEGER NOT NULL,
         content TEXT NOT NULL,
         metadata TEXT NOT NULL,
         created_at INTEGER NOT NULL
       )`,
    );
  }

  private checkProviderChange(): boolean {
    if (!this.providerInfo) {
      // No new identity supplied — record current dim and move on.
      this.writeInfo({
        provider: 'unknown',
        model: 'unknown',
        dimensions: this.dimensions,
      });
      return false;
    }
    const persisted = this.readInfo();
    if (!persisted) {
      this.writeInfo({
        provider: this.providerInfo.provider,
        model: this.providerInfo.model,
        dimensions: this.providerInfo.dimensions,
      });
      return false;
    }
    const changed =
      persisted.provider !== this.providerInfo.provider ||
      persisted.model !== this.providerInfo.model ||
      persisted.dimensions !== this.providerInfo.dimensions;
    if (changed) {
      this.dropDataTables();
      this.writeInfo({
        provider: this.providerInfo.provider,
        model: this.providerInfo.model,
        dimensions: this.providerInfo.dimensions,
      });
    }
    return changed;
  }

  private readInfo(): MetaRow | null {
    const rows = this.db.prepare(`SELECT key, value FROM ${this.tInfo}`).all() as Array<{
      key: string;
      value: string;
    }>;
    if (rows.length === 0) return null;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const dim = Number(map.get('dimensions'));
    if (!Number.isFinite(dim)) return null;
    return {
      provider: map.get('provider') ?? 'unknown',
      model: map.get('model') ?? 'unknown',
      dimensions: dim,
    };
  }

  private writeInfo(info: MetaRow): void {
    const stmt = this.db.prepare(`INSERT OR REPLACE INTO ${this.tInfo}(key, value) VALUES (?, ?)`);
    stmt.run('provider', info.provider);
    stmt.run('model', info.model);
    stmt.run('dimensions', String(info.dimensions));
  }

  private dropDataTables(): void {
    this.db.exec(`DROP TABLE IF EXISTS ${this.tVec}`);
    this.db.exec(`DROP TABLE IF EXISTS ${this.tMeta}`);
    // recreate the right schema for the active backend
    if (this.backend === 'sqlite-vec') this.ensureVecTable();
    else this.ensureBlobTable();
  }
}
