import { recordAudit } from '../shared';
import { type SourceConflict, conflictsBySource, isEdgeExpired } from './conflicts';
import { buildAdjacency, dijkstraWith, formatGraphContext, type PathStep } from './traversal';
import type {
  DifferentialChange,
  DifferentialStateInput,
  DifferentialStateResult,
  EntitySearchInput,
  EntitySearchResult,
  ExpandFromIdsInput,
  ExpandFromIdsResult,
  GraphEdge,
  GraphNode,
  GraphStore,
  TemporalQueryInput,
  TemporalQueryResult,
} from './types';

const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_MAX_RESULTS = 20;

function filterEdgesAsOf(edges: GraphEdge[], asOf?: string): GraphEdge[] {
  const live = edges.filter((e) => !e.deleted && !e.stale);
  // "Now" view: the latest version, and only while its valid-time is open.
  if (!asOf) {
    const nowMs = Date.now();
    return live.filter((e) => e.isLatest && !isEdgeExpired(e, nowMs));
  }
  const asOfMs = new Date(asOf).getTime();
  return live.filter((e) => {
    const commit = new Date(e.tcommit || e.createdAt).getTime();
    if (commit > asOfMs) return false;
    if (e.tvalid) {
      const valid = new Date(e.tvalid).getTime();
      if (valid > asOfMs) return false;
    }
    if (e.tvalidEnd) {
      const end = new Date(e.tvalidEnd).getTime();
      if (end < asOfMs) return false;
    }
    return true;
  });
}

function nameMatches(node: GraphNode, query: string): boolean {
  const q = query.toLowerCase();
  if (node.name.toLowerCase().includes(q)) return true;
  if (q.includes(node.name.toLowerCase()) && node.name.length >= 2) return true;
  if (node.aliases) {
    for (const alias of node.aliases) {
      const a = alias.toLowerCase();
      if (a.includes(q) || (q.includes(a) && a.length >= 2)) return true;
    }
  }
  return false;
}

function avgWeight(path: PathStep[]): number {
  const weights = path.filter((s) => s.edge).map((s) => s.edge!.weight);
  if (weights.length === 0) return 0.5;
  return weights.reduce((a, b) => a + b, 0) / weights.length;
}

/** Mean confidence of the path's edges; 1 when the path has none (seed only). */
function avgEdgeConfidence(path: PathStep[]): number {
  const cs = path.flatMap((s) => (s.edge ? [s.edge.confidence] : []));
  if (cs.length === 0) return 1;
  return cs.reduce((a, b) => a + b, 0) / cs.length;
}

/**
 * Fan-out damping for an entity that backs many memories: 1 for a node with one source, falling
 * with the square of the extra sources. An entity mentioned everywhere says little about any one
 * memory, so expanding through it should not flood the candidates. `strength` 0 disables it.
 */
export function hubFactor(sourceCount: number, strength = 0.001): number {
  if (strength <= 0) return 1;
  const extra = Math.max(sourceCount, 1) - 1;
  return 1 / (1 + strength * extra * extra);
}

/** Path score: relation strength × edge truth × end-node confidence, shorter is better. */
function pathScore(path: PathStep[], endNode: GraphNode, hubPenalty = 0): number {
  return (
    avgWeight(path) *
    avgEdgeConfidence(path) *
    (1 / path.length) *
    endNode.confidence *
    hubFactor(endNode.sourceIds.length, hubPenalty)
  );
}

export async function searchByEntities(
  store: GraphStore,
  input: EntitySearchInput,
): Promise<EntitySearchResult[]> {
  const maxDepth = input.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxResults = input.maxResults ?? DEFAULT_MAX_RESULTS;

  const allNodes = (await store.nodes.list()).filter((n) => !n.deleted && !n.stale);
  const allEdges = filterEdgesAsOf(await store.edges.list(), input.asOf);

  const candidates = allNodes.filter((n) => {
    if (input.project && n.project !== input.project) return false;
    return input.entities.some((q) => nameMatches(n, q));
  });

  const results: EntitySearchResult[] = [];
  const seen = new Set<string>();

  // Adjacency is a function of the (nodes, edges) snapshot, not the start —
  // build it once and reuse across every candidate walk. Rebuilding per
  // candidate is O(candidates · E) and was a recall stall on large graphs.
  const graph = buildAdjacency(allNodes, allEdges);

  for (const start of candidates) {
    const paths = dijkstraWith(start, graph, maxDepth);
    for (const [endId, path] of paths.entries()) {
      const endNode = path[path.length - 1]?.node;
      if (!endNode) continue;
      const pathLength = path.length;
      const score = pathScore(path, endNode);
      const graphContext = formatGraphContext(path, start);

      for (const sourceId of endNode.sourceIds) {
        const key = `${sourceId}|${start.id}|${endId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          sourceId,
          score: Math.round(score * 1000) / 1000,
          pathLength,
          graphContext,
          startNode: start,
          endNode,
        });
      }
    }

    for (const sourceId of start.sourceIds) {
      const key = `${sourceId}|${start.id}|self`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        sourceId,
        score: Math.round(start.confidence * 1000) / 1000,
        pathLength: 0,
        graphContext: `[${start.type}] ${start.name}`,
        startNode: start,
        endNode: start,
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  const sliced = results.slice(0, maxResults);
  recordAudit('graph_search_entities', input.entities.join('|'), 'system', {
    resultCount: sliced.length,
  });
  return sliced;
}

export async function expandFromIds(
  store: GraphStore,
  input: ExpandFromIdsInput,
): Promise<ExpandFromIdsResult[]> {
  const maxDepth = input.maxDepth ?? 1;
  const maxResults = input.maxResults ?? 10;
  const seedIds = new Set(input.sourceIds);

  const allNodes = (await store.nodes.list()).filter((n) => !n.deleted && !n.stale);
  const allEdges = filterEdgesAsOf(await store.edges.list(), input.asOf);

  const linkedNodes = allNodes.filter((n) =>
    n.sourceIds.some((sid) => seedIds.has(sid)),
  );

  const results: ExpandFromIdsResult[] = [];
  const seen = new Set<string>();

  // Build adjacency once for the whole snapshot; reuse across every linked
  // node. See searchByEntities for why per-node rebuild is O(nodes · E).
  const graph = buildAdjacency(allNodes, allEdges);

  for (const start of linkedNodes) {
    const paths = dijkstraWith(start, graph, maxDepth);
    for (const path of paths.values()) {
      const endNode = path[path.length - 1]?.node;
      if (!endNode) continue;
      const pathLength = path.length;
      const score = pathScore(path, endNode, input.hubPenalty ?? 0);
      const graphContext = formatGraphContext(path, start);

      for (const sourceId of endNode.sourceIds) {
        if (seedIds.has(sourceId)) continue;
        if (seen.has(sourceId)) continue;
        seen.add(sourceId);
        results.push({
          sourceId,
          score: Math.round(score * 1000) / 1000,
          pathLength,
          graphContext,
        });
      }
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, maxResults);
}

function findEntity(
  nodes: GraphNode[],
  entityName: string,
  type?: string,
): GraphNode | null {
  const q = entityName.toLowerCase();
  let best: GraphNode | null = null;
  for (const n of nodes) {
    if (n.deleted) continue;
    if (type && n.type !== type) continue;
    if (n.name.toLowerCase() === q) return n;
    if (!best && n.name.toLowerCase().includes(q)) best = n;
    if (!best && n.aliases?.some((a) => a.toLowerCase() === q)) best = n;
  }
  return best;
}

export async function temporalQuery(
  store: GraphStore,
  input: TemporalQueryInput,
): Promise<TemporalQueryResult> {
  const allNodes = await store.nodes.list();
  const entity = findEntity(allNodes, input.entityName, input.type);
  if (!entity) return { entity: null, currentEdges: [], historicalEdges: [] };

  const allEdges = (await store.edges.list()).filter(
    (e) =>
      !e.deleted &&
      (e.sourceNodeId === entity.id || e.targetNodeId === entity.id),
  );

  if (!input.asOf) {
    const currentEdges = allEdges.filter((e) => e.isLatest && !e.stale);
    const historicalEdges = input.includeHistory
      ? allEdges.filter((e) => !e.isLatest || e.stale)
      : [];
    return { entity, currentEdges, historicalEdges };
  }

  const asOfMs = new Date(input.asOf).getTime();
  const validAtAsOf: GraphEdge[] = [];
  const historical: GraphEdge[] = [];
  for (const edge of allEdges) {
    const commit = new Date(edge.tcommit || edge.createdAt).getTime();
    if (commit > asOfMs) {
      historical.push(edge);
      continue;
    }
    if (edge.tvalid) {
      const valid = new Date(edge.tvalid).getTime();
      if (valid > asOfMs) {
        historical.push(edge);
        continue;
      }
    }
    if (edge.tvalidEnd) {
      const end = new Date(edge.tvalidEnd).getTime();
      if (end < asOfMs) {
        historical.push(edge);
        continue;
      }
    }
    validAtAsOf.push(edge);
  }

  return {
    entity,
    currentEdges: validAtAsOf,
    historicalEdges: input.includeHistory ? historical : [],
  };
}

export async function differentialState(
  store: GraphStore,
  input: DifferentialStateInput,
): Promise<DifferentialStateResult> {
  const allNodes = await store.nodes.list();
  const entity = findEntity(allNodes, input.entityName, input.type);
  if (!entity) return { entity: null, totalChanges: 0, changes: [] };

  const fromMs = input.from ? new Date(input.from).getTime() : Number.NEGATIVE_INFINITY;
  const toMs = input.to ? new Date(input.to).getTime() : Number.POSITIVE_INFINITY;

  const edges = (await store.edges.list()).filter(
    (e) =>
      !e.deleted &&
      (e.sourceNodeId === entity.id || e.targetNodeId === entity.id),
  );

  const inWindow = (ts: string | undefined): boolean => {
    if (!ts) return false;
    const t = new Date(ts).getTime();
    return t >= fromMs && t <= toMs;
  };

  const nodeIndex = new Map(allNodes.map((n) => [n.id, n] as const));
  const changes: DifferentialChange[] = [];

  for (const edge of edges) {
    const created = inWindow(edge.tcommit || edge.createdAt);
    const validStart = inWindow(edge.tvalid);
    const validEnd = inWindow(edge.tvalidEnd);
    if (!created && !validStart && !validEnd) continue;

    const targetId = edge.sourceNodeId === entity.id ? edge.targetNodeId : edge.sourceNodeId;
    const target = nodeIndex.get(targetId);
    changes.push({
      edgeType: edge.type,
      targetNodeId: targetId,
      targetName: target?.name ?? targetId,
      validFrom: edge.tvalid,
      validTo: edge.tvalidEnd,
      reasoning: edge.context?.reasoning,
      sentiment: edge.context?.sentiment,
      version: edge.version,
      isLatest: edge.isLatest,
    });
  }

  changes.sort((a, b) => {
    const av = a.validFrom ?? '';
    const bv = b.validFrom ?? '';
    return av.localeCompare(bv);
  });

  return { entity, totalChanges: changes.length, changes };
}

/**
 * Conflict summary per memory id, for ids whose every backing edge was ended
 * or disputed. Uses the store's `edgesBySourceIds` when it has one; otherwise
 * one pass over the edge table. Callers run it only when confidence rerank is on.
 */
export async function graphConflictsForSources(
  store: GraphStore,
  sourceIds: string[],
): Promise<Map<string, SourceConflict>> {
  const wanted = new Set(sourceIds.filter((s) => s.length > 0));
  if (wanted.size === 0) return new Map();
  const edges = store.edgesBySourceIds
    ? await store.edgesBySourceIds([...wanted])
    : await store.edges.list();
  return conflictsBySource(edges, wanted);
}
