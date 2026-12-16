import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AuditEntry, AuditSink } from '../shared/audit.js';
import { openDatabase } from '../shared/sqlite-driver.js';
import { STORAGE } from './schema.js';

export interface SqliteAuditSinkOptions {
  /** Hot-store db path the audit table is created in. */
  dbPath: string;
}

export interface SqliteAuditSink {
  /** The sink function to hand to `setAuditSink`. */
  sink: AuditSink;
  /** Read back recent entries (newest first) — mostly for tests / inspection. */
  recent(limit?: number): AuditEntry[];
  count(): number;
}

export function createSqliteAuditSink(opts: SqliteAuditSinkOptions): SqliteAuditSink {
  const dbPath = resolve(opts.dbPath);
  mkdirSync(dirname(dbPath), { recursive: true });
  const { db } = openDatabase(dbPath);
  const table = `"${STORAGE.auditTable}"`;

  db.exec(
    `CREATE TABLE IF NOT EXISTS ${table}(
       seq INTEGER PRIMARY KEY AUTOINCREMENT,
       operation TEXT NOT NULL,
       entity_id TEXT NOT NULL,
       timestamp TEXT NOT NULL,
       actor TEXT NOT NULL,
       details TEXT
     )`,
  );

  const insert = db.prepare(
    `INSERT INTO ${table}(operation, entity_id, timestamp, actor, details)
     VALUES (?, ?, ?, ?, ?)`,
  );

  const sink: AuditSink = (entry: AuditEntry) => {
    try {
      insert.run(
        entry.operation,
        entry.entityId,
        entry.timestamp,
        entry.actor,
        entry.details ? JSON.stringify(entry.details) : null,
      );
    } catch {
      // Audit is best-effort; never let a logging failure surface into the
      // remember/recall path.
    }
  };

  return {
    sink,
    recent(limit = 100): AuditEntry[] {
      const rows = db
        .prepare(
          `SELECT operation, entity_id, timestamp, actor, details
           FROM ${table} ORDER BY seq DESC LIMIT ?`,
        )
        .all(limit) as Array<{
        operation: string;
        entity_id: string;
        timestamp: string;
        actor: string;
        details: string | null;
      }>;
      return rows.map((r) => ({
        operation: r.operation,
        entityId: r.entity_id,
        timestamp: r.timestamp,
        actor: r.actor,
        details: r.details ? (JSON.parse(r.details) as Record<string, unknown>) : undefined,
      }));
    },
    count(): number {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      return row.n;
    },
  };
}
