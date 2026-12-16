/**
 * Remote knowledge-graph contract — placeholder for hosted graph backends
 * (Neo4j / Neptune / hosted property graphs) where traversal and storage live
 * server-side.
 *
 * STATUS: interface + stub only. No concrete backend yet. Mirrors
 * `RemoteVectorStore` / `RemoteSearchIndex` so the storage facade gains a
 * typed extension point for a remote graph; a real adapter can be added later
 * without changing the assembly entry.
 *
 * This is deliberately a *minimal* contract, not a 1:1 mirror of the local
 * `GraphStore` (which carries bi-temporal decay, differential state, FTS, etc.).
 * A remote adapter implements the core write + neighbor-expansion surface recall
 * needs; richer local-only features stay local until a backend justifies them.
 */
export interface RemoteGraphNode<M extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  label: string;
  sourceIds: string[];
  metadata?: M;
}

export interface RemoteGraphEdge<M extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  kind: string;
  sourceIds: string[];
  metadata?: M;
}

export interface RemoteNeighborQuery {
  seedIds: string[];
  maxDepth?: number;
  limit?: number;
}

export interface RemoteGraphStore<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;

  upsertNodes(nodes: RemoteGraphNode<M>[]): Promise<void>;
  upsertEdges(edges: RemoteGraphEdge<M>[]): Promise<void>;
  /** Expand from seed node ids over edges; returns reached nodes. */
  expand(query: RemoteNeighborQuery): Promise<RemoteGraphNode<M>[]>;
  delete(ids: string[]): Promise<void>;
  close?(): void;
}

export interface Neo4jStubOptions {
  uri: string;
  user: string;
  password: string;
  database?: string;
}

/**
 * Placeholder Neo4j adapter. Declares the contract and throws a clear
 * "install neo4j-driver" error on use. Replace with a real adapter when a
 * hosted graph backend is wired up.
 */
export function createNeo4jStub<M extends Record<string, unknown> = Record<string, unknown>>(
  _opts: Neo4jStubOptions,
): RemoteGraphStore<M> {
  const unimpl = (op: string) => () => {
    throw new Error(
      `neo4j graph store is a stub. Install \`neo4j-driver\` and implement RemoteGraphStore for the ${op} operation.`,
    );
  };
  return {
    name: 'neo4j',
    upsertNodes: unimpl('upsertNodes'),
    upsertEdges: unimpl('upsertEdges'),
    expand: unimpl('expand'),
    delete: unimpl('delete'),
  };
}
