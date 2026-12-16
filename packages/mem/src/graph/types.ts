import type { Deletable, Store } from '../shared';
import type { EdgeConflictMark } from './conflicts';

export type { Deletable, Store };

export type GraphNodeType =
  | 'file'
  | 'function'
  | 'concept'
  | 'error'
  | 'decision'
  | 'pattern'
  | 'library'
  | 'person'
  | 'project'
  | 'preference'
  | 'location'
  | 'organization'
  | 'event'
  | 'topic'
  | 'tag'
  | 'custom';

export type GraphEdgeType =
  | 'uses'
  | 'imports'
  | 'modifies'
  | 'causes'
  | 'fixes'
  | 'depends_on'
  | 'related_to'
  | 'works_at'
  | 'prefers'
  | 'blocked_by'
  | 'caused_by'
  | 'optimizes_for'
  | 'rejected'
  | 'avoids'
  | 'located_in'
  | 'succeeded_by'
  | 'mentions'
  | 'custom';

export type GraphProvenance =
  | 'manual'
  | 'llm'
  | 'consolidation'
  | 'heuristic'
  | 'import';

export interface GraphNode {
  id: string;
  type: GraphNodeType;
  name: string;
  properties: Record<string, unknown>;
  sourceIds: string[];
  aliases?: string[];
  project?: string;
  tags: string[];
  confidence: number;
  reinforcements: number;
  decayRate: number;
  provenance: GraphProvenance;
  createdAt: string;
  updatedAt: string;
  lastReinforcedAt?: string;
  lastDecayedAt?: string;
  stale?: boolean;
  deleted?: boolean;
  deletedAt?: string;
}

export interface EdgeContext {
  reasoning?: string;
  sentiment?: 'positive' | 'negative' | 'neutral';
  alternatives?: string[];
  situationalFactors?: string[];
  confidence?: number;
  /** Set by conflict resolution; see `graph/conflicts.ts`. */
  conflict?: EdgeConflictMark;
}

export interface GraphEdge {
  id: string;
  type: GraphEdgeType;
  sourceNodeId: string;
  targetNodeId: string;
  weight: number;
  sourceIds: string[];
  context?: EdgeContext;
  confidence: number;
  reinforcements: number;
  decayRate: number;
  provenance: GraphProvenance;
  createdAt: string;
  updatedAt: string;
  lastReinforcedAt?: string;
  lastDecayedAt?: string;
  tcommit?: string;
  tvalid?: string;
  tvalidEnd?: string;
  version: number;
  supersededBy?: string;
  isLatest: boolean;
  stale?: boolean;
  deleted?: boolean;
  deletedAt?: string;
}

export interface EdgeIndexFilter {
  sourceNodeId?: string;
  targetNodeId?: string;
  endpointId?: string;
  type?: GraphEdgeType;
  types?: GraphEdgeType[];
  onlyLatest?: boolean;
  includeDeleted?: boolean;
  includeStale?: boolean;
  limit?: number;
}

export interface NodeIndexFilter {
  type?: GraphNodeType;
  types?: GraphNodeType[];
  project?: string | null;
  nameLike?: string;
  includeDeleted?: boolean;
  includeStale?: boolean;
  limit?: number;
}

export interface NodeFtsSearchOptions {
  limit?: number;
  project?: string | null;
  types?: GraphNodeType[];
}

export interface NodeFtsHit {
  node: GraphNode;
  score: number;
}

export interface GraphStore {
  nodes: Store<GraphNode>;
  edges: Store<GraphEdge>;
  history?: Store<GraphEdge>;
  /** Optional optimized predicate-based edge query backed by an index. */
  queryEdges?(filter: EdgeIndexFilter): Promise<GraphEdge[]>;
  /**
   * Optional: latest, live edges whose `sourceIds` contain any of `sourceIds`.
   * Lets conflict-aware recall avoid a full edge-table scan.
   */
  edgesBySourceIds?(sourceIds: string[]): Promise<GraphEdge[]>;
  /** Optional optimized predicate-based node query backed by an index. */
  queryNodes?(filter: NodeIndexFilter): Promise<GraphNode[]>;
  /** Optional FTS5-backed node name/aliases/tags search. */
  searchNodesFts?(query: string, options?: NodeFtsSearchOptions): Promise<NodeFtsHit[]>;
  /** Optional atomic multi-collection transaction. The callback runs synchronously;
   *  store operations resolve eagerly under SQLite-backed implementations. */
  transaction?<R>(fn: () => R): R;
}

export interface NodeUpsertInput {
  type: GraphNodeType;
  name: string;
  properties?: Record<string, unknown>;
  sourceIds?: string[];
  aliases?: string[];
  project?: string;
  tags?: string[];
  confidence?: number;
  provenance?: GraphProvenance;
}

export interface EdgeUpsertInput {
  type: GraphEdgeType;
  sourceNodeId: string;
  targetNodeId: string;
  weight?: number;
  sourceIds?: string[];
  context?: EdgeContext;
  confidence?: number;
  provenance?: GraphProvenance;
  tvalid?: string;
  tvalidEnd?: string;
}

export interface NeighborQuery {
  nodeId: string;
  edgeTypes?: GraphEdgeType[];
  direction?: 'outgoing' | 'incoming' | 'both';
  limit?: number;
}

export interface SubgraphQuery {
  startNodeId: string;
  maxDepth?: number;
  edgeTypes?: GraphEdgeType[];
  nodeTypes?: GraphNodeType[];
  limit?: number;
  includeStart?: boolean;
}

export interface Subgraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  depth: number;
}

export interface EntitySearchInput {
  entities: string[];
  maxDepth?: number;
  maxResults?: number;
  project?: string;
  asOf?: string;
}

export interface EntitySearchResult {
  sourceId: string;
  score: number;
  pathLength: number;
  graphContext: string;
  endNode: GraphNode;
  startNode: GraphNode;
}

export interface ExpandFromIdsInput {
  sourceIds: string[];
  maxDepth?: number;
  maxResults?: number;
  asOf?: string;
  /** Damps end nodes that back many sources: 1/(1+p·(n-1)²). Default 0 (off). */
  hubPenalty?: number;
}

export interface ExpandFromIdsResult {
  sourceId: string;
  score: number;
  pathLength: number;
  graphContext: string;
}

export interface TemporalQueryInput {
  entityName: string;
  type?: GraphNodeType;
  asOf?: string;
  includeHistory?: boolean;
}

export interface TemporalQueryResult {
  entity: GraphNode | null;
  currentEdges: GraphEdge[];
  historicalEdges: GraphEdge[];
}

export interface DifferentialStateInput {
  entityName: string;
  type?: GraphNodeType;
  from?: string;
  to?: string;
}

export interface DifferentialChange {
  edgeType: GraphEdgeType;
  targetNodeId: string;
  targetName: string;
  validFrom?: string;
  validTo?: string;
  reasoning?: string;
  sentiment?: 'positive' | 'negative' | 'neutral';
  version: number;
  isLatest: boolean;
}

export interface DifferentialStateResult {
  entity: GraphNode | null;
  totalChanges: number;
  changes: DifferentialChange[];
}

export interface GraphDecaySweepResult {
  nodesDecayed: number;
  nodesSoftDeleted: number;
  edgesDecayed: number;
  edgesSoftDeleted: number;
  /**
   * Edges that decayed faster because their valid-time had ended
   * (`tvalidEnd < now`). Subset of `edgesDecayed`; 0 when no edge carries a
   * past `tvalidEnd`. Surfaced for explainability — answers "how much of this
   * sweep was driven by the bitemporal expiry rule".
   */
  edgesExpiredAccelerated: number;
  totalNodes: number;
  totalEdges: number;
}

export interface GraphStats {
  totalNodes: number;
  totalEdges: number;
  liveNodes: number;
  liveEdges: number;
  nodesByType: Record<string, number>;
  edgesByType: Record<string, number>;
}

export interface GraphExport {
  version: 1;
  exportedAt: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  history: GraphEdge[];
}

export interface GraphImportOptions {
  /** When true, existing entries with same id are overwritten. Default: false (skip duplicates). */
  overwrite?: boolean;
}

export interface GraphImportResult {
  nodesImported: number;
  nodesSkipped: number;
  edgesImported: number;
  edgesSkipped: number;
  historyImported: number;
}
