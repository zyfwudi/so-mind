import type {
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
} from '../graph/types.js';
import type { Store } from '../shared/store.js';
import {
  type Col,
  type PgPoolLike,
  ensurePgSchema,
  escapeLike,
  num,
  pgJson,
  pgText,
  qt,
  quoteIdent,
  upsertRows,
  withInitLock,
  withTx,
} from './client.js';
import { nodePrefixTsquery } from './tsquery.js';

export const PG_GRAPH_SCHEMA_VERSION = 1;

type Row = Record<string, unknown>;

/** Empty arrays/objects are stored as SQL NULL, matching the SQLite store. */
function jsonOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as object).length === 0
  ) {
    return null;
  }
  return pgJson(value);
}

const J = (p: string): string => `${p}::jsonb`;

const NODE_COLS: Col[] = [
  { name: 'id' },
  { name: 'type' },
  { name: 'name' },
  { name: 'name_lower' },
  { name: 'project' },
  { name: 'properties', expr: J },
  { name: 'source_ids', expr: J },
  { name: 'aliases', expr: J },
  { name: 'tags', expr: J },
  { name: 'confidence' },
  { name: 'reinforcements' },
  { name: 'decay_rate' },
  { name: 'provenance' },
  { name: 'created_at' },
  { name: 'updated_at' },
  { name: 'last_reinforced_at' },
  { name: 'last_decayed_at' },
  { name: 'stale' },
  { name: 'deleted' },
  { name: 'deleted_at' },
  { name: 'search_text' },
];

const EDGE_COLS: Col[] = [
  { name: 'id' },
  { name: 'type' },
  { name: 'source_node_id' },
  { name: 'target_node_id' },
  { name: 'weight' },
  { name: 'source_ids', expr: J },
  { name: 'context', expr: J },
  { name: 'confidence' },
  { name: 'reinforcements' },
  { name: 'decay_rate' },
  { name: 'provenance' },
  { name: 'version' },
  { name: 'is_latest' },
  { name: 'superseded_by' },
  { name: 'created_at' },
  { name: 'updated_at' },
  { name: 'last_reinforced_at' },
  { name: 'last_decayed_at' },
  { name: 'tcommit' },
  { name: 'tvalid' },
  { name: 'tvalid_end' },
  { name: 'stale' },
  { name: 'deleted' },
  { name: 'deleted_at' },
];

function nodeToValues(n: GraphNode): unknown[] {
  const searchText = [n.name, ...(n.aliases ?? []), ...(n.tags ?? [])].join(' ').toLowerCase();
  return [
    pgText(n.id),
    n.type,
    pgText(n.name),
    pgText(n.name.toLowerCase()),
    n.project ?? null,
    jsonOrNull(n.properties),
    jsonOrNull(n.sourceIds),
    jsonOrNull(n.aliases),
    jsonOrNull(n.tags),
    n.confidence,
    n.reinforcements,
    n.decayRate,
    n.provenance,
    n.createdAt,
    n.updatedAt,
    n.lastReinforcedAt ?? null,
    n.lastDecayedAt ?? null,
    !!n.stale,
    !!n.deleted,
    n.deletedAt ?? null,
    pgText(searchText),
  ];
}

function rowToNode(r: Row): GraphNode {
  return {
    id: r.id,
    type: r.type as GraphNodeType,
    name: r.name,
    project: r.project ?? undefined,
    properties: r.properties ?? {},
    sourceIds: r.source_ids ?? [],
    aliases: r.aliases ?? undefined,
    tags: r.tags ?? [],
    confidence: Number(r.confidence),
    reinforcements: num(r.reinforcements),
    decayRate: Number(r.decay_rate),
    provenance: r.provenance as GraphProvenance,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastReinforcedAt: r.last_reinforced_at ?? undefined,
    lastDecayedAt: r.last_decayed_at ?? undefined,
    stale: r.stale ? true : undefined,
    deleted: r.deleted ? true : undefined,
    deletedAt: r.deleted_at ?? undefined,
  } as GraphNode;
}

function edgeToValues(e: GraphEdge): unknown[] {
  return [
    pgText(e.id),
    e.type,
    pgText(e.sourceNodeId),
    pgText(e.targetNodeId),
    e.weight,
    jsonOrNull(e.sourceIds),
    jsonOrNull(e.context),
    e.confidence,
    e.reinforcements,
    e.decayRate,
    e.provenance,
    e.version,
    !!e.isLatest,
    e.supersededBy ?? null,
    e.createdAt,
    e.updatedAt,
    e.lastReinforcedAt ?? null,
    e.lastDecayedAt ?? null,
    e.tcommit ?? null,
    e.tvalid ?? null,
    e.tvalidEnd ?? null,
    !!e.stale,
    !!e.deleted,
    e.deletedAt ?? null,
  ];
}

function rowToEdge(r: Row): GraphEdge {
  return {
    id: r.id,
    type: r.type as GraphEdgeType,
    sourceNodeId: r.source_node_id,
    targetNodeId: r.target_node_id,
    weight: Number(r.weight),
    sourceIds: r.source_ids ?? [],
    context: r.context ?? undefined,
    confidence: Number(r.confidence),
    reinforcements: num(r.reinforcements),
    decayRate: Number(r.decay_rate),
    provenance: r.provenance as GraphProvenance,
    version: num(r.version),
    isLatest: !!r.is_latest,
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
  } as GraphEdge;
}

/** Generic row-per-entity store; subclasses only supply the codec. */
class PgRowStore<T extends { id: string }> implements Store<T> {
  constructor(
    private readonly pool: PgPoolLike,
    private readonly table: string,
    private readonly cols: Col[],
    private readonly toValues: (v: T) => unknown[],
    private readonly fromRow: (r: Row) => T,
    private readonly ready: () => Promise<void>,
  ) {}

  async get(id: string): Promise<T | null> {
    await this.ready();
    const { rows } = await this.pool.query<Row>(`SELECT * FROM ${this.table} WHERE id = $1`, [id]);
    return rows[0] ? this.fromRow(rows[0]) : null;
  }

  async list(): Promise<T[]> {
    await this.ready();
    const { rows } = await this.pool.query<Row>(`SELECT * FROM ${this.table}`);
    return rows.map(this.fromRow);
  }

  async set(id: string, value: T): Promise<void> {
    await this.setMany([[id, value]]);
  }

  async setMany(items: Array<[string, T]>): Promise<void> {
    await this.ready();
    if (items.length === 0) return;
    const rows = items.map(([id, v]) => this.toValues(v.id === id ? v : { ...v, id }));
    await withTx(this.pool, (q) => upsertRows(q, this.table, this.cols, rows));
  }

  async delete(id: string): Promise<void> {
    await this.deleteMany([id]);
  }

  async deleteMany(ids: string[]): Promise<void> {
    await this.ready();
    if (ids.length === 0) return;
    await this.pool.query(`DELETE FROM ${this.table} WHERE id = ANY($1::text[])`, [
      ids.map(pgText),
    ]);
  }
}

export interface PgGraphStoreOptions {
  pool: PgPoolLike;
  schema?: string;
}

/**
 * Postgres graph store. Same logical model as `SqliteGraphStore` (`graph_nodes`,
 * `graph_edges`, `graph_edge_history`), with jsonb for list/object columns and a
 * generated tsvector for node-name search.
 *
 * NOTE: `transaction()` is intentionally not provided. The interface's
 * synchronous `transaction(fn)` cannot wrap async I/O, so graph/core.ts takes
 * its sequential `await` fallback. Each `setMany` is still atomic on its own;
 * multi-collection writes (edge + history) are not.
 */
export class PgGraphStore implements GraphStore {
  nodes: Store<GraphNode>;
  edges: Store<GraphEdge>;
  history: Store<GraphEdge>;

  private readonly pool: PgPoolLike;
  private readonly schema?: string;
  private readonly tNodes: string;
  private readonly tEdges: string;
  private readonly tHistory: string;
  private initP?: Promise<void>;

  constructor(opts: PgGraphStoreOptions) {
    this.pool = opts.pool;
    this.schema = opts.schema;
    this.tNodes = qt(opts.schema, 'graph_nodes');
    this.tEdges = qt(opts.schema, 'graph_edges');
    this.tHistory = qt(opts.schema, 'graph_edge_history');
    const ready = () => this.init();
    this.nodes = new PgRowStore(this.pool, this.tNodes, NODE_COLS, nodeToValues, rowToNode, ready);
    this.edges = new PgRowStore(this.pool, this.tEdges, EDGE_COLS, edgeToValues, rowToEdge, ready);
    this.history = new PgRowStore(
      this.pool,
      this.tHistory,
      EDGE_COLS,
      edgeToValues,
      rowToEdge,
      ready,
    );
  }

  init(): Promise<void> {
    this.initP ??= this.doInit();
    return this.initP;
  }

  private async doInit(): Promise<void> {
    await withInitLock(this.pool, async (q) => {
      await ensurePgSchema(q, this.schema);
      await q.query(`CREATE TABLE IF NOT EXISTS ${qt(this.schema, 'graph_schema_version')} (
        version integer PRIMARY KEY, applied_at bigint NOT NULL, description text)`);
      await q.query(`CREATE TABLE IF NOT EXISTS ${this.tNodes} (
        id text PRIMARY KEY, type text NOT NULL, name text NOT NULL, name_lower text NOT NULL,
        project text, properties jsonb, source_ids jsonb, aliases jsonb, tags jsonb,
        confidence double precision NOT NULL, reinforcements integer NOT NULL,
        decay_rate double precision NOT NULL, provenance text NOT NULL,
        created_at text NOT NULL, updated_at text NOT NULL,
        last_reinforced_at text, last_decayed_at text,
        stale boolean NOT NULL DEFAULT false, deleted boolean NOT NULL DEFAULT false, deleted_at text,
        search_text text NOT NULL DEFAULT '',
        tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED)`);
      const ix = (name: string, on: string, table = this.tNodes) =>
        q.query(`CREATE INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${table} ${on}`);
      await ix('ix_graph_nodes_type', '(type)');
      await ix('ix_graph_nodes_project', '(project)');
      await ix('ix_graph_nodes_name_lower', '(name_lower text_pattern_ops)');
      await ix('ix_graph_nodes_live', '(deleted, stale)');
      await ix('ix_graph_nodes_tsv', 'USING gin (tsv)');

      const edgeCols = `
        id text PRIMARY KEY, type text NOT NULL, source_node_id text NOT NULL, target_node_id text NOT NULL,
        weight double precision NOT NULL, source_ids jsonb, context jsonb,
        confidence double precision NOT NULL, reinforcements integer NOT NULL,
        decay_rate double precision NOT NULL, provenance text NOT NULL,
        version integer NOT NULL, is_latest boolean NOT NULL, superseded_by text,
        created_at text NOT NULL, updated_at text NOT NULL,
        last_reinforced_at text, last_decayed_at text, tcommit text, tvalid text, tvalid_end text,
        stale boolean NOT NULL DEFAULT false, deleted boolean NOT NULL DEFAULT false, deleted_at text`;
      await q.query(`CREATE TABLE IF NOT EXISTS ${this.tEdges} (${edgeCols})`);
      await q.query(`CREATE TABLE IF NOT EXISTS ${this.tHistory} (${edgeCols})`);
      await ix('ix_graph_edges_source', '(source_node_id, type, is_latest)', this.tEdges);
      await ix('ix_graph_edges_target', '(target_node_id, type, is_latest)', this.tEdges);
      await ix('ix_graph_edges_type', '(type, is_latest)', this.tEdges);
      await ix('ix_graph_edges_tvalid', '(tvalid)', this.tEdges);
      await ix('ix_graph_edges_superseded_by', '(superseded_by)', this.tEdges);
      await ix('ix_graph_edge_history_source', '(source_node_id)', this.tHistory);
      await ix('ix_graph_edge_history_target', '(target_node_id)', this.tHistory);
      await q.query(
        `INSERT INTO ${qt(this.schema, 'graph_schema_version')}(version, applied_at, description)
         VALUES ($1, $2, 'initial') ON CONFLICT DO NOTHING`,
        [PG_GRAPH_SCHEMA_VERSION, Date.now()],
      );
    });
  }

  async queryEdges(filter: EdgeIndexFilter): Promise<GraphEdge[]> {
    return this.edgesIn(this.tEdges, filter);
  }

  async queryHistory(filter: EdgeIndexFilter): Promise<GraphEdge[]> {
    return this.edgesIn(this.tHistory, filter);
  }

  private async edgesIn(table: string, f: EdgeIndexFilter): Promise<GraphEdge[]> {
    await this.init();
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };
    if (f.sourceNodeId) where.push(`source_node_id = ${bind(f.sourceNodeId)}`);
    if (f.targetNodeId) where.push(`target_node_id = ${bind(f.targetNodeId)}`);
    if (f.endpointId) {
      const p = bind(f.endpointId);
      where.push(`(source_node_id = ${p} OR target_node_id = ${p})`);
    }
    if (f.type) where.push(`type = ${bind(f.type)}`);
    if (f.types && f.types.length > 0) where.push(`type = ANY(${bind(f.types)}::text[])`);
    if (f.onlyLatest) where.push('is_latest');
    if (!f.includeDeleted) where.push('NOT deleted');
    if (!f.includeStale) where.push('NOT stale');
    let sql = `SELECT * FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
    if (f.limit !== undefined) sql += ` LIMIT ${Math.max(0, f.limit | 0)}`;
    const { rows } = await this.pool.query<Row>(sql, params);
    return rows.map(rowToEdge);
  }

  async queryNodes(f: NodeIndexFilter): Promise<GraphNode[]> {
    await this.init();
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };
    if (f.type) where.push(`type = ${bind(f.type)}`);
    if (f.types && f.types.length > 0) where.push(`type = ANY(${bind(f.types)}::text[])`);
    if (f.project !== undefined) {
      where.push(f.project === null ? 'project IS NULL' : `project = ${bind(f.project)}`);
    }
    if (f.nameLike) {
      where.push(
        `name_lower LIKE ${bind(`%${escapeLike(f.nameLike.toLowerCase())}%`)} ESCAPE '\\'`,
      );
    }
    if (!f.includeDeleted) where.push('NOT deleted');
    if (!f.includeStale) where.push('NOT stale');
    let sql = `SELECT * FROM ${this.tNodes}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
    if (f.limit !== undefined) sql += ` LIMIT ${Math.max(0, f.limit | 0)}`;
    const { rows } = await this.pool.query<Row>(sql, params);
    return rows.map(rowToNode);
  }

  async searchNodesFts(query: string, options: NodeFtsSearchOptions = {}): Promise<NodeFtsHit[]> {
    await this.init();
    const tsq = nodePrefixTsquery(query.trim());
    if (!tsq) return [];
    const params: unknown[] = [tsq];
    const where = ['n.tsv @@ q.query', 'NOT n.deleted', 'NOT n.stale'];
    if (options.project !== undefined) {
      if (options.project === null) where.push('n.project IS NULL');
      else {
        params.push(options.project);
        where.push(`n.project = $${params.length}`);
      }
    }
    if (options.types && options.types.length > 0) {
      params.push(options.types);
      where.push(`n.type = ANY($${params.length}::text[])`);
    }
    params.push(Math.max(1, (options.limit ?? 20) | 0));
    const { rows } = await this.pool.query<Row>(
      `SELECT n.*, ts_rank(n.tsv, q.query) AS rank
         FROM ${this.tNodes} n, to_tsquery('simple', $1) AS q(query)
        WHERE ${where.join(' AND ')}
        ORDER BY rank DESC, n.id
        LIMIT $${params.length}`,
      params,
    );
    // Squash ts_rank into (0, 1); callers rank positionally, the scale is cosmetic.
    return rows.map((r) => ({ node: rowToNode(r), score: Number(r.rank) / (1 + Number(r.rank)) }));
  }

  async count(): Promise<{ nodes: number; edges: number; history: number }> {
    await this.init();
    const c = async (t: string) =>
      num(
        (await this.pool.query<{ c: unknown }>(`SELECT count(*) AS c FROM ${t}`)).rows[0]?.c ?? 0,
      );
    return {
      nodes: await c(this.tNodes),
      edges: await c(this.tEdges),
      history: await c(this.tHistory),
    };
  }

  close(): void {
    /* the pool is owned by the facade */
  }
}
