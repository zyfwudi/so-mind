import type { GraphStats, GraphStore } from './types';

export async function graphStats(store: GraphStore): Promise<GraphStats> {
  const nodes = await store.nodes.list();
  const edges = await store.edges.list();
  const nodesByType: Record<string, number> = {};
  const edgesByType: Record<string, number> = {};
  let liveNodes = 0;
  let liveEdges = 0;

  for (const node of nodes) {
    nodesByType[node.type] = (nodesByType[node.type] ?? 0) + 1;
    if (!node.deleted) liveNodes++;
  }
  for (const edge of edges) {
    edgesByType[edge.type] = (edgesByType[edge.type] ?? 0) + 1;
    if (!edge.deleted && edge.isLatest) liveEdges++;
  }

  return {
    totalNodes: nodes.length,
    totalEdges: edges.length,
    liveNodes,
    liveEdges,
    nodesByType,
    edgesByType,
  };
}
