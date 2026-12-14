import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const nodeRequire = createRequire(__filename);

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  pragma(str: string, options?: { simple?: boolean }): unknown;
  transaction<T>(fn: (...args: unknown[]) => T): (...args: unknown[]) => T;
  close(): void;
  readonly open: boolean;
  native(): unknown;
}

export type SqliteBackend = 'node-sqlite' | 'better-sqlite3';

class NodeSqliteAdapter implements SqliteDatabase {
  private _db: any;
  private _txDepth = 0;

  constructor(dbPath: string) {
    const { DatabaseSync } = nodeRequire('node:sqlite');
    try {
      this._db = new DatabaseSync(dbPath, { allowExtension: true });
    } catch {
      this._db = new DatabaseSync(dbPath);
    }
  }

  get open(): boolean {
    return this._db.isOpen;
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this._db.prepare(sql);
    return {
      run(...params: unknown[]) {
        const r = stmt.run(...params);
        return {
          changes: Number(r?.changes ?? 0),
          lastInsertRowid: r?.lastInsertRowid ?? 0,
        };
      },
      get(...params: unknown[]) {
        return stmt.get(...params);
      },
      all(...params: unknown[]) {
        return stmt.all(...params);
      },
    };
  }

  exec(sql: string): void {
    this._db.exec(sql);
  }

  pragma(str: string, options?: { simple?: boolean }): unknown {
    const trimmed = str.trim();
    if (trimmed.includes('=')) {
      this._db.exec(`PRAGMA ${trimmed}`);
      return;
    }
    const row = this._db.prepare(`PRAGMA ${trimmed}`).get();
    if (options?.simple) {
      return row && typeof row === 'object' ? Object.values(row)[0] : row;
    }
    return row;
  }

  transaction<T>(fn: (...args: unknown[]) => T): (...args: unknown[]) => T {
    return (...args: unknown[]) => {
      const nested = this._txDepth > 0;
      const name = `sp_${this._txDepth}`;
      this._db.exec(nested ? `SAVEPOINT ${name}` : 'BEGIN');
      this._txDepth++;
      try {
        const result = fn(...args);
        this._txDepth--;
        this._db.exec(nested ? `RELEASE ${name}` : 'COMMIT');
        return result;
      } catch (error) {
        this._txDepth--;
        if (nested) {
          this._db.exec(`ROLLBACK TO ${name}`);
          this._db.exec(`RELEASE ${name}`);
        } else {
          this._db.exec('ROLLBACK');
        }
        throw error;
      }
    };
  }

  close(): void {
    if (this._db.isOpen) this._db.close();
  }

  native(): unknown {
    return this._db;
  }
}

class BetterSqlite3Adapter implements SqliteDatabase {
  private _db: any;

  constructor(dbPath: string) {
    const Database = nodeRequire('better-sqlite3');
    this._db = new Database(dbPath);
  }

  get open(): boolean {
    return this._db.open;
  }

  prepare(sql: string): SqliteStatement {
    return this._db.prepare(sql);
  }

  exec(sql: string): void {
    this._db.exec(sql);
  }

  pragma(str: string, options?: { simple?: boolean }): unknown {
    return this._db.pragma(str, options);
  }

  transaction<T>(fn: (...args: unknown[]) => T): (...args: unknown[]) => T {
    return this._db.transaction(fn);
  }

  close(): void {
    if (this._db.open) this._db.close();
  }

  native(): unknown {
    return this._db;
  }
}

const pool = new Map<string, { db: SqliteDatabase; backend: SqliteBackend }>();

export function openDatabase(path: string): { db: SqliteDatabase; backend: SqliteBackend } {
  const resolved = resolve(path);
  const existing = pool.get(resolved);
  if (existing) return existing;

  let entry: { db: SqliteDatabase; backend: SqliteBackend };
  try {
    entry = { db: new NodeSqliteAdapter(resolved), backend: 'node-sqlite' };
  } catch {
    try {
      entry = { db: new BetterSqlite3Adapter(resolved), backend: 'better-sqlite3' };
    } catch {
      throw new Error(
        'No SQLite driver available. Use Node.js >= 22 (built-in node:sqlite) ' +
          'or install better-sqlite3.',
      );
    }
  }

  pool.set(resolved, entry);
  return entry;
}

export function closeDatabase(path: string): void {
  const resolved = resolve(path);
  const entry = pool.get(resolved);
  if (entry) {
    entry.db.close();
    pool.delete(resolved);
  }
}
