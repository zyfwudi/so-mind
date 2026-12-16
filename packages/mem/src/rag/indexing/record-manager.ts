import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../../shared/sqlite-driver.js';
import type { SourceRecord } from './types.js';

export interface RecordManager {
  exists(sourceId: string): Promise<boolean>;
  get(sourceId: string): Promise<SourceRecord | null>;
  upsert(record: SourceRecord): Promise<void>;
  upsertMany(records: SourceRecord[]): Promise<void>;
  listKeys(opts?: { groupId?: string; updatedBefore?: number; updatedAfter?: number }): Promise<string[]>;
  delete(sourceIds: string[]): Promise<void>;
  close(): void;
}

export interface SqliteRecordManagerOptions {
  dbPath: string;
  namespace: string;
}

/**
 * SQLite-backed record manager for incremental indexing. Tracks the
 * mapping from `sourceId` → `vectorId` and a content hash so the indexer
 * can:
 *   1. Skip writing when the chunk text hasn't changed.
 *   2. Find stale records to delete after a re-ingest (`cleanup` modes).
 *
 * Mirrors the contract used by langchainjs's `index()` helper.
 */
export class SqliteRecordManager implements RecordManager {
  private readonly db: SqliteDatabase;
  private readonly table: string;

  constructor(opts: SqliteRecordManagerOptions) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(opts.namespace)) {
      throw new Error(`invalid namespace: ${opts.namespace}`);
    }
    const dbPath = resolve(opts.dbPath);
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath).db;
    this.table = `"rag_records_${opts.namespace}"`;
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${this.table}(
         source_id TEXT PRIMARY KEY NOT NULL,
         vector_id TEXT NOT NULL,
         content_hash TEXT NOT NULL,
         group_id TEXT,
         updated_at INTEGER NOT NULL
       )`,
    );
    this.db.exec(`CREATE INDEX IF NOT EXISTS ${strip(this.table)}_group ON ${this.table}(group_id)`);
  }

  async exists(sourceId: string): Promise<boolean> {
    const row = this.db.prepare(`SELECT 1 FROM ${this.table} WHERE source_id = ?`).get(sourceId);
    return row !== undefined && row !== null;
  }

  async get(sourceId: string): Promise<SourceRecord | null> {
    const row = this.db
      .prepare(
        `SELECT source_id, vector_id, content_hash, group_id, updated_at
         FROM ${this.table} WHERE source_id = ?`,
      )
      .get(sourceId) as
      | { source_id: string; vector_id: string; content_hash: string; group_id: string | null; updated_at: number }
      | undefined;
    if (!row) return null;
    return {
      sourceId: row.source_id,
      vectorId: row.vector_id,
      contentHash: row.content_hash,
      groupId: row.group_id ?? undefined,
      updatedAt: Number(row.updated_at),
    };
  }

  async upsert(record: SourceRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO ${this.table}(source_id, vector_id, content_hash, group_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET
           vector_id=excluded.vector_id,
           content_hash=excluded.content_hash,
           group_id=excluded.group_id,
           updated_at=excluded.updated_at`,
      )
      .run(record.sourceId, record.vectorId, record.contentHash, record.groupId ?? null, record.updatedAt);
  }

  async upsertMany(records: SourceRecord[]): Promise<void> {
    if (records.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO ${this.table}(source_id, vector_id, content_hash, group_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         vector_id=excluded.vector_id,
         content_hash=excluded.content_hash,
         group_id=excluded.group_id,
         updated_at=excluded.updated_at`,
    );
    const tx = this.db.transaction(() => {
      for (const r of records) {
        stmt.run(r.sourceId, r.vectorId, r.contentHash, r.groupId ?? null, r.updatedAt);
      }
    });
    tx();
  }

  async listKeys(
    opts: { groupId?: string; updatedBefore?: number; updatedAfter?: number } = {},
  ): Promise<string[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.groupId !== undefined) {
      where.push('group_id = ?');
      params.push(opts.groupId);
    }
    if (opts.updatedBefore !== undefined) {
      where.push('updated_at < ?');
      params.push(opts.updatedBefore);
    }
    if (opts.updatedAfter !== undefined) {
      where.push('updated_at > ?');
      params.push(opts.updatedAfter);
    }
    const sql = `SELECT source_id FROM ${this.table}${where.length ? ' WHERE ' + where.join(' AND ') : ''}`;
    const rows = this.db.prepare(sql).all(...params) as Array<{ source_id: string }>;
    return rows.map((r) => r.source_id);
  }

  async delete(sourceIds: string[]): Promise<void> {
    if (sourceIds.length === 0) return;
    const stmt = this.db.prepare(`DELETE FROM ${this.table} WHERE source_id = ?`);
    const tx = this.db.transaction(() => {
      for (const id of sourceIds) stmt.run(id);
    });
    tx();
  }

  close(): void {
    /* shared pool */
  }
}

function strip(quoted: string): string {
  return quoted.replace(/"/g, '');
}
