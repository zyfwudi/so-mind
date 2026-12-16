import type { GraphEdge, GraphNode } from './types';

export class MinHeap<T> {
  private heap: T[] = [];

  constructor(private compare: (a: T, b: T) => number) {}

  size(): number {
    return this.heap.length;
  }

  push(value: T): void {
    this.heap.push(value);
    this.bubbleUp(this.heap.length - 1);
  }

  pop(): T | undefined {
    if (this.heap.length === 0) return undefined;
    const top = this.heap[0];
    const last = this.heap.pop() as T;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.compare(this.heap[i], this.heap[parent]) < 0) {
        [this.heap[i], this.heap[parent]] = [this.heap[parent], this.heap[i]];
        i = parent;
      } else break;
    }
  }

  private sinkDown(i: number): void {
    const n = this.heap.length;
    while (true) {
      const left = 2 * i + 1;
      const right = 2 * i + 2;
      let smallest = i;
      if (left < n && this.compare(this.heap[left], this.heap[smallest]) < 0) smallest = left;
      if (right < n && this.compare(this.heap[right], this.heap[smallest]) < 0) smallest = right;
      if (smallest === i) break;
      [this.heap[i], this.heap[smallest]] = [this.heap[smallest], this.heap[i]];
      i = smallest;
    }
  }
}

export interface PathStep {
  node: GraphNode;
  edge?: GraphEdge;
}

interface HeapItem {
  nodeId: string;
  depth: number;
  cost: number;
}

/** Neighbor adjacency + node lookup, shared across many single-source walks. */
export interface GraphAdjacency {
  nodeIndex: Map<string, GraphNode>;
  adjacency: Map<string, Array<{ neighborId: string; edge: GraphEdge }>>;
}

/**
 * Build the undirected adjacency list and node index once. Callers that run
 * many single-source walks over the *same* graph snapshot (entity search,
 * id expansion) must build this once and reuse it — rebuilding per start node
 * turns a k-source expansion into O(k · E), which is what stalled recall on
 * large corpora.
 */
export function buildAdjacency(nodes: GraphNode[], edges: GraphEdge[]): GraphAdjacency {
  const nodeIndex = new Map<string, GraphNode>();
  for (const n of nodes) nodeIndex.set(n.id, n);

  const adjacency = new Map<string, Array<{ neighborId: string; edge: GraphEdge }>>();
  for (const edge of edges) {
    if (edge.deleted || edge.stale) continue;
    if (!adjacency.has(edge.sourceNodeId)) adjacency.set(edge.sourceNodeId, []);
    if (!adjacency.has(edge.targetNodeId)) adjacency.set(edge.targetNodeId, []);
    adjacency.get(edge.sourceNodeId)!.push({ neighborId: edge.targetNodeId, edge });
    adjacency.get(edge.targetNodeId)!.push({ neighborId: edge.sourceNodeId, edge });
  }
  return { nodeIndex, adjacency };
}

/**
 * Weighted BFS/Dijkstra from `start` over a *prebuilt* adjacency. Use this in
 * hot loops so the adjacency (O(E)) is paid once, not once per source.
 */
export function dijkstraWith(
  start: GraphNode,
  graph: GraphAdjacency,
  maxDepth: number,
): Map<string, PathStep[]> {
  const { nodeIndex, adjacency } = graph;
  if (!nodeIndex.has(start.id)) nodeIndex.set(start.id, start);

  const dist = new Map<string, number>();
  const pathTo = new Map<string, PathStep[]>();
  dist.set(start.id, 0);
  pathTo.set(start.id, []);

  const heap = new MinHeap<HeapItem>((a, b) => a.cost - b.cost);
  heap.push({ nodeId: start.id, depth: 0, cost: 0 });

  while (heap.size() > 0) {
    const top = heap.pop() as HeapItem;
    const { nodeId, depth, cost } = top;
    if (cost > (dist.get(nodeId) ?? Number.POSITIVE_INFINITY)) continue;
    if (depth >= maxDepth) continue;

    const neighbors = adjacency.get(nodeId) ?? [];
    const currentPath = pathTo.get(nodeId) ?? [];

    for (const { neighborId, edge } of neighbors) {
      const neighborNode = nodeIndex.get(neighborId);
      if (!neighborNode || neighborNode.deleted) continue;

      const w = Math.max(edge.weight, 0.01);
      const newCost = cost + 1 / w;
      const prev = dist.get(neighborId) ?? Number.POSITIVE_INFINITY;
      if (newCost < prev) {
        dist.set(neighborId, newCost);
        pathTo.set(neighborId, [...currentPath, { node: neighborNode, edge }]);
        heap.push({ nodeId: neighborId, depth: depth + 1, cost: newCost });
      }
    }
  }

  pathTo.delete(start.id);
  return pathTo;
}

/**
 * Single-source convenience wrapper: builds adjacency then walks. Prefer
 * `buildAdjacency` + `dijkstraWith` when expanding from many sources over one
 * snapshot.
 */
export function dijkstra(
  start: GraphNode,
  nodes: GraphNode[],
  edges: GraphEdge[],
  maxDepth: number,
): Map<string, PathStep[]> {
  return dijkstraWith(start, buildAdjacency(nodes, edges), maxDepth);
}

export function formatGraphContext(path: PathStep[], start: GraphNode): string {
  const parts: string[] = [`[${start.type}] ${start.name}`];
  for (const step of path) {
    if (step.edge) parts.push(`--${step.edge.type}-->`);
    parts.push(`[${step.node.type}] ${step.node.name}`);
  }
  return parts.join(' ');
}
