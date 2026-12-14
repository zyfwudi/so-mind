import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Deletable, Store } from './store';
import {
  type SqliteBackend,
  type SqliteDatabase,
  closeDatabase,
  openDatabase,
} from './sqlite-driver';

export function configureConnection(db: SqliteDatabase): void {
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('cache_size = -64000');
  db.pragma('temp_store = MEMORY');
  db.pragma('mmap_size = 268435456');
}

export class SqliteStore<T extends Deletable> implements Store<T> {
  private db: SqliteDatabase;
  private dbPath: string;
  private collection: string;
  readonly backend: SqliteBackend;

  constructor(dbPath: string, collection: string) {
    this.dbPath = resolve(dbPath);
    this.collection = collection;
    mkdirSync(dirname(this.dbPath), { recursive: true });

    const { db, backend } = openDatabase(this.dbPath);
    this.db = db;
    this.backend = backend;

    configureConnection(this.db);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS "${collection}" (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL)`,
    );
  }

  async get(id: string): Promise<T | null> {
    const row = this.db.prepare(`SELECT data FROM "${this.collection}" WHERE id = ?`).get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as T) : null;
  }

  async set(id: string, value: T): Promise<void> {
    this.db
      .prepare(`INSERT OR REPLACE INTO "${this.collection}" (id, data) VALUES (?, ?)`)
      .run(id, JSON.stringify(value));
  }

  async list(): Promise<T[]> {
    const rows = this.db.prepare(`SELECT data FROM "${this.collection}"`).all() as Array<{
      data: string;
    }>;
    return rows.map((r) => JSON.parse(r.data) as T);
  }

  ensureGeneratedIndex(col: string, jsonPath: string): void {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) {
      throw new Error(`SqliteStore.ensureGeneratedIndex: invalid column '${col}'`);
    }
    // json_extract path is a bound literal, not interpolated SQL grammar, but
    // guard its shape anyway since it reaches DDL text via the column def.
    if (!/^\$[A-Za-z0-9_.$\[\]]*$/.test(jsonPath)) {
      throw new Error(`SqliteStore.ensureGeneratedIndex: invalid json path '${jsonPath}'`);
    }
    const idx = `idx_${this.collection}_${col}`;
    try {
      this.db.exec(
        `ALTER TABLE "${this.collection}" ADD COLUMN "${col}" ` +
          `GENERATED ALWAYS AS (json_extract(data, '${jsonPath}')) VIRTUAL`,
      );
    } catch (e) {
      // Column already added on a prior open — the only tolerated failure.
      if (!/duplicate column name/i.test(String((e as Error).message))) throw e;
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS "${idx}" ON "${this.collection}" ("${col}")`);
  }

  async listByColumn(col: string, value: string): Promise<T[]> {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) {
      throw new Error(`SqliteStore.listByColumn: invalid column '${col}'`);
    }
    const rows = this.db
      .prepare(`SELECT data FROM "${this.collection}" WHERE "${col}" = ?`)
      .all(value) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as T);
  }

  async listByJsonArrayContains(jsonPath: string, values: string[]): Promise<T[]> {
    if (!/^\$[A-Za-z0-9_.$\[\]]*$/.test(jsonPath)) {
      throw new Error(`SqliteStore.listByJsonArrayContains: invalid json path '${jsonPath}'`);
    }
    const found = new Map<string, T>();
    const CHUNK = 500;
    for (let i = 0; i < values.length; i += CHUNK) {
      const chunk = values.slice(i, i + CHUNK);
      const marks = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, data FROM "${this.collection}" WHERE EXISTS ` +
            `(SELECT 1 FROM json_each("${this.collection}".data, '${jsonPath}') WHERE value IN (${marks}))`,
        )
        .all(...chunk) as Array<{ id: string; data: string }>;
      for (const r of rows) if (!found.has(r.id)) found.set(r.id, JSON.parse(r.data) as T);
    }
    return [...found.values()];
  }

  async delete(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM "${this.collection}" WHERE id = ?`).run(id);
  }

  async setMany(items: Array<[string, T]>): Promise<void> {
    const insert = this.db.transaction((...args: unknown[]) => {
      const batch = args[0] as Array<[string, T]>;
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO "${this.collection}" (id, data) VALUES (?, ?)`,
      );
      for (const [id, value] of batch) {
        stmt.run(id, JSON.stringify(value));
      }
    });
    insert(items);
  }

  async deleteMany(ids: string[]): Promise<void> {
    const del = this.db.transaction((...args: unknown[]) => {
      const batch = args[0] as string[];
      const stmt = this.db.prepare(`DELETE FROM "${this.collection}" WHERE id = ?`);
      for (const id of batch) {
        stmt.run(id);
      }
    });
    del(ids);
  }

  transaction<R>(fn: () => R): R {
    return this.db.transaction(fn)();
  }

  withImmediate<R>(fn: (tx: { get(id: string): T | null; set(id: string, value: T): void }) => R): R {
    const tx = {
      get: (id: string): T | null => {
        const row = this.db.prepare(`SELECT data FROM "${this.collection}" WHERE id = ?`).get(id) as
          | { data: string }
          | undefined;
        return row ? (JSON.parse(row.data) as T) : null;
      },
      set: (id: string, value: T): void => {
        this.db
          .prepare(`INSERT OR REPLACE INTO "${this.collection}" (id, data) VALUES (?, ?)`)
          .run(id, JSON.stringify(value));
      },
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(tx);
      if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error('SqliteStore.withImmediate: callback must be synchronous (no await)');
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string) {
    return this.db.prepare(sql);
  }

  count(): number {
    const row = this.db.prepare(`SELECT COUNT(*) as cnt FROM "${this.collection}"`).get() as {
      cnt: number;
    };
    return row.cnt;
  }

  has(id: string): boolean {
    const row = this.db.prepare(`SELECT 1 FROM "${this.collection}" WHERE id = ? LIMIT 1`).get(id);
    return row !== undefined;
  }

  getJournalMode(): string {
    const raw = this.db.pragma('journal_mode', { simple: true });
    return String(raw ?? '').toLowerCase();
  }

  optimize(): void {
    this.db.exec('VACUUM');
    this.db.exec('ANALYZE');
  }

  close(): void {
    closeDatabase(this.dbPath);
  }
}
