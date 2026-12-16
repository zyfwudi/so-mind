import { recordAudit } from '../shared';
import type {
  GraphEdge,
  GraphExport,
  GraphImportOptions,
  GraphImportResult,
  GraphNode,
  GraphStore,
} from './types';

export async function exportGraph(store: GraphStore): Promise<GraphExport> {
  const [nodes, edges, history] = await Promise.all([
    store.nodes.list(),
    store.edges.list(),
    store.history ? store.history.list() : Promise.resolve([] as GraphEdge[]),
  ]);
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    nodes,
    edges,
    history,
  };
}

export async function importGraph(
  store: GraphStore,
  data: GraphExport,
  options: GraphImportOptions = {},
): Promise<GraphImportResult> {
  if (data.version !== 1) {
    throw new Error(`importGraph: unsupported version ${data.version}`);
  }
  const overwrite = options.overwrite ?? false;

  const nodeWrites: Array<[string, GraphNode]> = [];
  let nodesSkipped = 0;
  for (const node of data.nodes) {
    const existing = await store.nodes.get(node.id);
    if (existing && !overwrite) {
      nodesSkipped++;
      continue;
    }
    nodeWrites.push([node.id, node]);
  }

  const edgeWrites: Array<[string, GraphEdge]> = [];
  let edgesSkipped = 0;
  for (const edge of data.edges) {
    const existing = await store.edges.get(edge.id);
    if (existing && !overwrite) {
      edgesSkipped++;
      continue;
    }
    edgeWrites.push([edge.id, edge]);
  }

  const historyWrites: Array<[string, GraphEdge]> = [];
  if (store.history) {
    for (const edge of data.history ?? []) {
      const existing = await store.history.get(edge.id);
      if (existing && !overwrite) continue;
      historyWrites.push([edge.id, edge]);
    }
  }

  const runWrites = (): void => {
    if (nodeWrites.length > 0) void store.nodes.setMany(nodeWrites);
    if (edgeWrites.length > 0) void store.edges.setMany(edgeWrites);
    if (store.history && historyWrites.length > 0) {
      void store.history.setMany(historyWrites);
    }
  };
  if (store.transaction) store.transaction(runWrites);
  else {
    if (nodeWrites.length > 0) await store.nodes.setMany(nodeWrites);
    if (edgeWrites.length > 0) await store.edges.setMany(edgeWrites);
    if (store.history && historyWrites.length > 0) {
      await store.history.setMany(historyWrites);
    }
  }

  recordAudit('graph_import', `${data.nodes.length}n_${data.edges.length}e`, 'system', {
    nodesImported: nodeWrites.length,
    edgesImported: edgeWrites.length,
  });

  return {
    nodesImported: nodeWrites.length,
    nodesSkipped,
    edgesImported: edgeWrites.length,
    edgesSkipped,
    historyImported: historyWrites.length,
  };
}
