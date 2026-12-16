import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { InMemoryStore } from '../shared';
import {
  closeDatabase,
  openDatabase,
  type SqliteDatabase,
  type SqliteStatement,
} from '../shared/sqlite-driver';
import { applySchema, getSchemaVersion } from './schema';
import type {
  Deletable,
  EdgeIndexFilter,
  GraphEdge,
  GraphEdgeType,
  GraphNode,
  GraphNodeType,
  GraphProvenance,
  GraphStore,
  NodeFtsHit,
  NodeFtsSearchOptions,
  NodeIndexFilter,
  Store,
} from './types';

export class InMemoryGraphStore implements GraphStore {
  nodes = new InMemoryStore<GraphNode>();
  edges = new InMemoryStore<GraphEdge>();
  history = new InMemoryStore<GraphEdge>();

  transaction<R>(fn: () => R): R {
    return fn();
  }
}

function configureConnection(db: SqliteDatabase): void {
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('cache_size = -64000');
  db.pragma('temp_store = MEMORY');
  db.pragma('mmap_size = 268435456');
}

function bool01(value: boolean | undefined): number {
  return value ? 1 : 0;
}

function jsonOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  if (typeof value === 'object' && Object.keys(value as object).length === 0) return null;
  return JSON.stringify(value);
}

function parseJsonOrUndef<T>(raw: string | null): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  return JSON.parse(raw) as T;
}

interface NodeRow {
  id: string;
  type: string;
  name: string;
  name_lower: string;
  project: string | null;
  properties: string | null;
  source_ids: string | null;
  aliases: string | null;
  tags: string | null;
  confidence: number;
  reinforcements: number;
  decay_rate: number;
  provenance: string;
  created_at: string;
  updated_at: string;
  last_reinforced_at: string | null;
  last_decayed_at: string | null;
  stale: number;
  deleted: number;
  deleted_at: string | null;
}

function nodeToRow(n: GraphNode): NodeRow {
  return {
    id: n.id,
    type: n.type,
    name: n.name,
    name_lower: n.name.toLowerCase(),
    project: n.project ?? null,
    properties: jsonOrNull(n.properties),
    source_ids: jsonOrNull(n.sourceIds),
    aliases: jsonOrNull(n.aliases),
    tags: jsonOrNull(n.tags),
    confidence: n.confidence,
    reinforcements: n.reinforcements,
    decay_rate: n.decayRate,
    provenance: n.provenance,
    created_at: n.createdAt,
    updated_at: n.updatedAt,
    last_reinforced_at: n.lastReinforcedAt ?? null,
    last_decayed_at: n.lastDecayedAt ?? null,
    stale: bool01(n.stale),
    deleted: bool01(n.deleted),
    deleted_at: n.deletedAt ?? null,
  };
}

function rowToNode(r: NodeRow): GraphNode {
  return {
    id: r.id,
    type: r.type as GraphNodeType,
    name: r.name,
    project: r.project ?? undefined,
    properties: parseJsonOrUndef<Record<string, unknown>>(r.properties) ?? {},
    sourceIds: parseJsonOrUndef<string[]>(r.source_ids) ?? [],
    aliases: parseJsonOrUndef<string[]>(r.aliases),
    tags: parseJsonOrUndef<string[]>(r.tags) ?? [],
    confidence: r.confidence,
    reinforcements: r.reinforcements,
    decayRate: r.decay_rate,
    provenance: r.provenance as GraphProvenance,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastReinforcedAt: r.last_reinforced_at ?? undefined,
    lastDecayedAt: r.last_decayed_at ?? undefined,
    stale: r.stale ? true : undefined,
    deleted: r.deleted ? true : undefined,
    deletedAt: r.deleted_at ?? undefined,
  };
}

interface EdgeRow {
  id: string;
  type: string;
  source_node_id: string;
  target_node_id: string;
  weight: number;
  source_ids: string | null;
  context: string | null;
  confidence: number;
  reinforcements: number;
  decay_rate: number;
  provenance: string;
  version: number;
  is_latest: number;
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
  last_reinforced_at: string | null;
  last_decayed_at: string | null;
  tcommit: string | null;
  tvalid: string | null;
  tvalid_end: string | null;
  stale: number;
  deleted: number;
  deleted_at: string | null;
}

function edgeToRow(e: GraphEdge): EdgeRow {
  return {
    id: e.id,
    type: e.type,
    source_node_id: e.sourceNodeId,
    target_node_id: e.targetNodeId,
    weight: e.weight,
    source_ids: jsonOrNull(e.sourceIds),
    context: jsonOrNull(e.context),
    confidence: e.confidence,
    reinforcements: e.reinforcements,
    decay_rate: e.decayRate,
    provenance: e.provenance,
    version: e.version,
    is_latest: bool01(e.isLatest),
    superseded_by: e.supersededBy ?? null,
    created_at: e.createdAt,
    updated_at: e.updatedAt,
    last_reinforced_at: e.lastReinforcedAt ?? null,
    last_decayed_at: e.lastDecayedAt ?? null,
    tcommit: e.tcommit ?? null,
    tvalid: e.tvalid ?? null,
    tvalid_end: e.tvalidEnd ?? null,
    stale: bool01(e.stale),
    deleted: bool01(e.deleted),
    deleted_at: e.deletedAt ?? null,
  };
}

function rowToEdge(r: EdgeRow): GraphEdge {
  return {
    id: r.id,
    type: r.type as GraphEdgeType,
    sourceNodeId: r.source_node_id,
    targetNodeId: r.target_node_id,
    weight: r.weight,
    sourceIds: parseJsonOrUndef<string[]>(r.source_ids) ?? [],
    context: parseJsonOrUndef(r.context),
    confidence: r.confidence,
    reinforcements: r.reinforcements,
    decayRate: r.decay_rate,
    provenance: r.provenance as GraphProvenance,
    version: r.version,
    isLatest: r.is_latest === 1,
    supersededBy: r.superseded_by ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastReinforcedAt: r.last_reinforced_at ?? undefined,
    lastDecayedAt: r.last_decayed_at ?? undefined,
    tcommit: r.tcommit ?? undefined,
    tvalid: r.tvalid ?? undefined,
    tvalidEnd: r.tvalid_end ?? undefined,
    stale: r.stale ? true : undefined,
    deleted: r.deleted ? true : undefined,
    deletedAt: r.deleted_at ?? undefined,
  };
}

interface PreparedNodeStmts {
  upsert: SqliteStatement;
  get: SqliteStatement;
  delete: SqliteStatement;
  listAll: SqliteStatement;
}

interface PreparedEdgeStmts {
  upsert: SqliteStatement;
  get: SqliteStatement;
  delete: SqliteStatement;
  listAll: SqliteStatement;
}

class ColumnNodeStore implements Store<GraphNode> {
  private stmts: PreparedNodeStmts;

  constructor(private db: SqliteDatabase) {
    this.stmts = {
      upsert: db.prepare(`
        INSERT OR REPLACE INTO graph_nodes (
          id, type, name, name_lower, project, properties, source_ids, aliases, tags,
          confidence, reinforcements, decay_rate, provenance,
          created_at, updated_at, last_reinforced_at, last_decayed_at,
          stale, deleted, deleted_at
        ) VALUES (
          @id, @type, @name, @name_lower, @project, @properties, @source_ids, @aliases, @tags,
          @confidence, @reinforcements, @decay_rate, @provenance,
          @created_at, @updated_at, @last_reinforced_at, @last_decayed_at,
          @stale, @deleted, @deleted_at
        )
      `),
      get: db.prepare('SELECT * FROM graph_nodes WHERE id = ?'),
      delete: db.prepare('DELETE FROM graph_nodes WHERE id = ?'),
      listAll: db.prepare('SELECT * FROM graph_nodes'),
    };
  }

  async get(id: string): Promise<GraphNode | null> {
    const row = this.stmts.get.get(id) as NodeRow | undefined;
    return row ? rowToNode(row) : null;
  }

  async set(id: string, value: GraphNode): Promise<void> {
    if (value.id !== id) value = { ...value, id };
    this.stmts.upsert.run(nodeToRow(value) as unknown as Record<string, unknown>);
  }

  async list(): Promise<GraphNode[]> {
    const rows = this.stmts.listAll.all() as NodeRow[];
    return rows.map(rowToNode);
  }

  async delete(id: string): Promise<void> {
    this.stmts.delete.run(id);
  }

  async setMany(items: Array<[string, GraphNode]>): Promise<void> {
    const stmt = this.stmts.upsert;
    const tx = this.db.transaction((...args: unknown[]) => {
      const batch = args[0] as Array<[string, GraphNode]>;
      for (const [id, value] of batch) {
        const row = nodeToRow(value.id === id ? value : { ...value, id });
        stmt.run(row as unknown as Record<string, unknown>);
      }
    });
    tx(items);
  }

  async deleteMany(ids: string[]): Promise<void> {
    const stmt = this.stmts.delete;
    const tx = this.db.transaction((...args: unknown[]) => {
      const batch = args[0] as string[];
      for (const id of batch) stmt.run(id);
    });
    tx(ids);
  }
}

class ColumnEdgeStore implements Store<GraphEdge> {
  private stmts: PreparedEdgeStmts;

  constructor(
    private db: SqliteDatabase,
    private table: 'graph_edges' | 'graph_edge_history',
  ) {
    this.stmts = {
      upsert: db.prepare(`
        INSERT OR REPLACE INTO ${table} (
          id, type, source_node_id, target_node_id, weight, source_ids, context,
          confidence, reinforcements, decay_rate, provenance,
          version, is_latest, superseded_by,
          created_at, updated_at, last_reinforced_at, last_decayed_at,
          tcommit, tvalid, tvalid_end,
          stale, deleted, deleted_at
        ) VALUES (
          @id, @type, @source_node_id, @target_node_id, @weight, @source_ids, @context,
          @confidence, @reinforcements, @decay_rate, @provenance,
          @version, @is_latest, @superseded_by,
          @created_at, @updated_at, @last_reinforced_at, @last_decayed_at,
          @tcommit, @tvalid, @tvalid_end,
          @stale, @deleted, @deleted_at
        )
      `),
      get: db.prepare(`SELECT * FROM ${table} WHERE id = ?`),
      delete: db.prepare(`DELETE FROM ${table} WHERE id = ?`),
      listAll: db.prepare(`SELECT * FROM ${table}`),
    };
  }

  async get(id: string): Promise<GraphEdge | null> {
    const row = this.stmts.get.get(id) as EdgeRow | undefined;
    return row ? rowToEdge(row) : null;
  }

  async set(id: string, value: GraphEdge): Promise<void> {
    if (value.id !== id) value = { ...value, id };
    this.stmts.upsert.run(edgeToRow(value) as unknown as Record<string, unknown>);
  }

  async list(): Promise<GraphEdge[]> {
    const rows = this.stmts.listAll.all() as EdgeRow[];
    return rows.map(rowToEdge);
  }

  async delete(id: string): Promise<void> {
    this.stmts.delete.run(id);
  }

  async setMany(items: Array<[string, GraphEdge]>): Promise<void> {
    const stmt = this.stmts.upsert;
    const tx = this.db.transaction((...args: unknown[]) => {
      const batch = args[0] as Array<[string, GraphEdge]>;
      for (const [id, value] of batch) {
        const row = edgeToRow(value.id === id ? value : { ...value, id });
        stmt.run(row as unknown as Record<string, unknown>);
      }
    });
    tx(items);
  }

  async deleteMany(ids: string[]): Promise<void> {
    const stmt = this.stmts.delete;
    const tx = this.db.transaction((...args: unknown[]) => {
      const batch = args[0] as string[];
      for (const id of batch) stmt.run(id);
    });
    tx(ids);
  }
}

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export class SqliteGraphStore implements GraphStore {
  private db: SqliteDatabase;
  private dbPath: string;
  nodes: Store<GraphNode>;
  edges: Store<GraphEdge>;
  history: Store<GraphEdge>;

  constructor(dbPath: string) {
    this.dbPath = resolve(dbPath);
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const { db } = openDatabase(this.dbPath);
    this.db = db;
    configureConnection(db);
    applySchema(db);
    this.nodes = new ColumnNodeStore(db);
    this.edges = new ColumnEdgeStore(db, 'graph_edges');
    this.history = new ColumnEdgeStore(db, 'graph_edge_history');
  }

  transaction<R>(fn: () => R): R {
    return this.db.transaction(fn as (...args: unknown[]) => R)();
  }

  async queryEdges(filter: EdgeIndexFilter): Promise<GraphEdge[]> {
    return this._queryEdgesIn('graph_edges', filter);
  }

  async edgesBySourceIds(sourceIds: string[]): Promise<GraphEdge[]> {
    const out = new Map<string, GraphEdge>();
    // Batched to stay under SQLite's bound-parameter limit on large sweeps.
    for (let i = 0; i < sourceIds.length; i += 500) {
      const batch = sourceIds.slice(i, i + 500);
      const placeholders = batch.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT * FROM graph_edges
            WHERE is_latest = 1 AND deleted = 0 AND stale = 0
              AND EXISTS (SELECT 1 FROM json_each(graph_edges.source_ids) WHERE value IN (${placeholders}))`,
        )
        .all(...batch) as EdgeRow[];
      for (const r of rows) out.set(r.id, rowToEdge(r));
    }
    return [...out.values()];
  }

  async queryHistory(filter: EdgeIndexFilter): Promise<GraphEdge[]> {
    return this._queryEdgesIn('graph_edge_history', filter);
  }

  private _queryEdgesIn(table: string, filter: EdgeIndexFilter): GraphEdge[] {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filter.sourceNodeId) {
      where.push('source_node_id = ?');
      params.push(filter.sourceNodeId);
    }
    if (filter.targetNodeId) {
      where.push('target_node_id = ?');
      params.push(filter.targetNodeId);
    }
    if (filter.endpointId) {
      where.push('(source_node_id = ? OR target_node_id = ?)');
      params.push(filter.endpointId, filter.endpointId);
    }
    if (filter.type) {
      where.push('type = ?');
      params.push(filter.type);
    }
    if (filter.types && filter.types.length > 0) {
      where.push(`type IN (${filter.types.map(quoteSqlString).join(',')})`);
    }
    if (filter.onlyLatest) where.push('is_latest = 1');
    if (!filter.includeDeleted) where.push('deleted = 0');
    if (!filter.includeStale) where.push('stale = 0');

    let sql = `SELECT * FROM ${table}`;
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    if (filter.limit !== undefined) sql += ` LIMIT ${Math.max(0, filter.limit | 0)}`;

    const rows = this.db.prepare(sql).all(...params) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  async queryNodes(filter: NodeIndexFilter): Promise<GraphNode[]> {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filter.type) {
      where.push('type = ?');
      params.push(filter.type);
    }
    if (filter.types && filter.types.length > 0) {
      where.push(`type IN (${filter.types.map(quoteSqlString).join(',')})`);
    }
    if (filter.project !== undefined) {
      if (filter.project === null) where.push('project IS NULL');
      else {
        where.push('project = ?');
        params.push(filter.project);
      }
    }
    if (filter.nameLike) {
      where.push('name_lower LIKE ?');
      params.push(`%${filter.nameLike.toLowerCase()}%`);
    }
    if (!filter.includeDeleted) where.push('deleted = 0');
    if (!filter.includeStale) where.push('stale = 0');

    let sql = 'SELECT * FROM graph_nodes';
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    if (filter.limit !== undefined) sql += ` LIMIT ${Math.max(0, filter.limit | 0)}`;

    const rows = this.db.prepare(sql).all(...params) as NodeRow[];
    return rows.map(rowToNode);
  }

  async searchNodesFts(
    query: string,
    options: NodeFtsSearchOptions = {},
  ): Promise<NodeFtsHit[]> {
    const limit = options.limit ?? 20;
    const trimmed = query.trim();
    if (!trimmed) return [];

    const ftsQuery = trimmed
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\s]/gu, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 0)
      // A 1-char `token*` prefix (e.g. "a*", "i*") matches a huge slice of the
      // node vocabulary, and OR-ing several such terms then bm25-ranking across
      // the whole table is what stalled recall for tens of seconds. Prefix-scan
      // only terms long enough to be selective; keep 1-char terms as exact.
      .map((t) => (t.length >= 2 ? `${t}*` : t))
      .join(' OR ');
    if (!ftsQuery) return [];

    const where: string[] = ['graph_nodes_fts MATCH ?', 'n.deleted = 0', 'n.stale = 0'];
    const params: unknown[] = [ftsQuery];

    if (options.project !== undefined) {
      if (options.project === null) where.push('n.project IS NULL');
      else {
        where.push('n.project = ?');
        params.push(options.project);
      }
    }
    if (options.types && options.types.length > 0) {
      where.push(`n.type IN (${options.types.map(quoteSqlString).join(',')})`);
    }

    const sql = `
      SELECT n.*, bm25(graph_nodes_fts) AS bm25
      FROM graph_nodes_fts
      JOIN graph_nodes n ON n.rowid = graph_nodes_fts.rowid
      WHERE ${where.join(' AND ')}
      ORDER BY bm25 ASC
      LIMIT ${Math.max(1, limit | 0)}
    `;
    const rows = this.db.prepare(sql).all(...params) as Array<NodeRow & { bm25: number }>;
    // fts5 bm25() is negative and more-relevant = more-negative, so relevance
    // is `-bm25`. Squash with rel/(1+rel): bounded (0,1) and *increasing* in
    // relevance, which is what every consumer assumes (callers rank score
    // descending and multiply it by idf). Clamping `max(0, bm25)` instead
    // collapsed every row to score 1, discarding match quality entirely.
    return rows.map((r) => {
      const rel = Math.max(0, -r.bm25);
      return { node: rowToNode(r), score: rel / (1 + rel) };
    });
  }

  count(): { nodes: number; edges: number; history: number } {
    return {
      nodes: (this.db.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get() as { c: number }).c,
      edges: (this.db.prepare('SELECT COUNT(*) AS c FROM graph_edges').get() as { c: number }).c,
      history: (
        this.db.prepare('SELECT COUNT(*) AS c FROM graph_edge_history').get() as { c: number }
      ).c,
    };
  }

  schemaVersion(): number {
    return getSchemaVersion(this.db);
  }

  optimize(): void {
    this.db.exec("INSERT INTO graph_nodes_fts(graph_nodes_fts) VALUES('optimize');");
    this.db.exec('ANALYZE;');
  }

  vacuum(): void {
    this.db.exec('VACUUM;');
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  close(): void {
    closeDatabase(this.dbPath);
  }
}

// Re-export for tests if anyone imports Deletable from here
export type { Deletable };
