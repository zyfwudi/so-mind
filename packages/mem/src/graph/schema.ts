import type { SqliteDatabase } from '../shared/sqlite-driver';

export const SCHEMA_VERSION = 1;

const NODE_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  name_lower TEXT NOT NULL,
  project TEXT,
  properties TEXT,
  source_ids TEXT,
  aliases TEXT,
  tags TEXT,
  confidence REAL NOT NULL,
  reinforcements INTEGER NOT NULL,
  decay_rate REAL NOT NULL,
  provenance TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_reinforced_at TEXT,
  last_decayed_at TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS ix_graph_nodes_type ON graph_nodes(type);
CREATE INDEX IF NOT EXISTS ix_graph_nodes_project ON graph_nodes(project);
CREATE INDEX IF NOT EXISTS ix_graph_nodes_name_lower ON graph_nodes(name_lower);
CREATE INDEX IF NOT EXISTS ix_graph_nodes_type_project ON graph_nodes(type, project);
CREATE INDEX IF NOT EXISTS ix_graph_nodes_live ON graph_nodes(deleted, stale);
CREATE INDEX IF NOT EXISTS ix_graph_nodes_provenance ON graph_nodes(provenance);
`;

const EDGE_COLUMNS = `
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL,
  source_node_id TEXT NOT NULL,
  target_node_id TEXT NOT NULL,
  weight REAL NOT NULL,
  source_ids TEXT,
  context TEXT,
  confidence REAL NOT NULL,
  reinforcements INTEGER NOT NULL,
  decay_rate REAL NOT NULL,
  provenance TEXT NOT NULL,
  version INTEGER NOT NULL,
  is_latest INTEGER NOT NULL,
  superseded_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_reinforced_at TEXT,
  last_decayed_at TEXT,
  tcommit TEXT,
  tvalid TEXT,
  tvalid_end TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT
`;

const EDGE_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS graph_edges (${EDGE_COLUMNS});

CREATE INDEX IF NOT EXISTS ix_graph_edges_source_type_latest
  ON graph_edges(source_node_id, type, is_latest);
CREATE INDEX IF NOT EXISTS ix_graph_edges_target_type_latest
  ON graph_edges(target_node_id, type, is_latest);
CREATE INDEX IF NOT EXISTS ix_graph_edges_type_latest
  ON graph_edges(type, is_latest);
CREATE INDEX IF NOT EXISTS ix_graph_edges_latest_live
  ON graph_edges(is_latest, deleted, stale);
CREATE INDEX IF NOT EXISTS ix_graph_edges_provenance
  ON graph_edges(provenance);
CREATE INDEX IF NOT EXISTS ix_graph_edges_tvalid
  ON graph_edges(tvalid);
CREATE INDEX IF NOT EXISTS ix_graph_edges_tvalid_end
  ON graph_edges(tvalid_end);
CREATE INDEX IF NOT EXISTS ix_graph_edges_superseded_by
  ON graph_edges(superseded_by);
`;

const HISTORY_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS graph_edge_history (${EDGE_COLUMNS});

CREATE INDEX IF NOT EXISTS ix_graph_edge_history_source
  ON graph_edge_history(source_node_id);
CREATE INDEX IF NOT EXISTS ix_graph_edge_history_target
  ON graph_edge_history(target_node_id);
CREATE INDEX IF NOT EXISTS ix_graph_edge_history_superseded_by
  ON graph_edge_history(superseded_by);
`;

const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS graph_nodes_fts USING fts5(
  name,
  aliases,
  tags,
  content='graph_nodes',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS graph_nodes_ai AFTER INSERT ON graph_nodes BEGIN
  INSERT INTO graph_nodes_fts(rowid, name, aliases, tags)
  VALUES (
    NEW.rowid,
    NEW.name,
    CASE WHEN NEW.aliases IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.aliases)), '')
    END,
    CASE WHEN NEW.tags IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.tags)), '')
    END
  );
END;

CREATE TRIGGER IF NOT EXISTS graph_nodes_ad AFTER DELETE ON graph_nodes BEGIN
  INSERT INTO graph_nodes_fts(graph_nodes_fts, rowid, name, aliases, tags)
  VALUES (
    'delete',
    OLD.rowid,
    OLD.name,
    CASE WHEN OLD.aliases IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(OLD.aliases)), '')
    END,
    CASE WHEN OLD.tags IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(OLD.tags)), '')
    END
  );
END;

CREATE TRIGGER IF NOT EXISTS graph_nodes_au AFTER UPDATE ON graph_nodes BEGIN
  INSERT INTO graph_nodes_fts(graph_nodes_fts, rowid, name, aliases, tags)
  VALUES (
    'delete',
    OLD.rowid,
    OLD.name,
    CASE WHEN OLD.aliases IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(OLD.aliases)), '')
    END,
    CASE WHEN OLD.tags IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(OLD.tags)), '')
    END
  );
  INSERT INTO graph_nodes_fts(rowid, name, aliases, tags)
  VALUES (
    NEW.rowid,
    NEW.name,
    CASE WHEN NEW.aliases IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.aliases)), '')
    END,
    CASE WHEN NEW.tags IS NULL THEN ''
         ELSE COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.tags)), '')
    END
  );
END;
`;

const VERSION_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS graph_schema_version (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL,
  description TEXT
);
`;

export const SCHEMA_DDL = [
  VERSION_TABLE_DDL,
  NODE_TABLE_DDL,
  EDGE_TABLE_DDL,
  HISTORY_TABLE_DDL,
  FTS_DDL,
].join('\n');

export function applySchema(db: SqliteDatabase): void {
  db.exec(SCHEMA_DDL);
  db.prepare(
    'INSERT OR IGNORE INTO graph_schema_version (version, applied_at, description) VALUES (?, ?, ?)',
  ).run(SCHEMA_VERSION, Date.now(), 'initial');
}

export function getSchemaVersion(db: SqliteDatabase): number {
  const row = db
    .prepare('SELECT MAX(version) AS v FROM graph_schema_version')
    .get() as { v: number | null } | undefined;
  return row?.v ?? 0;
}
