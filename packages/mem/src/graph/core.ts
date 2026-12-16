import { recordAudit, sha256Fingerprint } from '../shared';
import {
  type EdgeConflictMark,
  type EdgeConflictOptions,
  type ResolvedConflictConfig,
  challengeRejection,
  conflictMarkOf,
  detectEdgeConflicts,
  inputsConflict,
  isEdgeExpired,
  isHistoricalInput,
  resolveConflictConfig,
  validTimeOrder,
  withConflictMark,
  withoutConflictMark,
} from './conflicts';
import type {
  EdgeUpsertInput,
  GraphDecaySweepResult,
  GraphEdge,
  GraphEdgeType,
  GraphNode,
  GraphNodeType,
  GraphProvenance,
  GraphStore,
  NeighborQuery,
  NodeUpsertInput,
  Subgraph,
  SubgraphQuery,
} from './types';

const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;
const CONFIDENCE_FLOOR = 0.05;
/**
 * Valid-time decay accelerator. An edge whose `tvalidEnd` is in the past states
 * a fact that has *stopped being true* (e.g. "worked at X" after leaving X).
 * Such an expired edge decays this many times faster than a still-valid one, so
 * the bitemporal `tvalidEnd` axis (already stored and used by `filterEdgesAsOf`
 * on the query side) finally drives decay too — closing the "schema has it,
 * decay ignores it" gap. Edges without `tvalidEnd` (the vast majority) are
 * unaffected and follow the plain `decayRate * weeksSince` path unchanged.
 */
export const EXPIRED_EDGE_DECAY_MULTIPLIER = 3.0;
const DEFAULT_NODE_DECAY = 0.05;
const DEFAULT_EDGE_DECAY = 0.05;
const DEFAULT_NODE_CONFIDENCE = 0.5;
const DEFAULT_EDGE_CONFIDENCE = 0.5;
const DEFAULT_EDGE_WEIGHT = 0.5;
const DEFAULT_PROVENANCE: GraphProvenance = 'manual';
const MAX_SUBGRAPH_DEPTH = 5;

export function nodeIdFor(type: GraphNodeType, name: string, project?: string): string {
  const key = project ? `${project}\n${type}\n${name}` : `${type}\n${name}`;
  return sha256Fingerprint(key, 'gn_');
}

export function edgeIdFor(
  sourceNodeId: string,
  type: GraphEdgeType,
  targetNodeId: string,
  version = 1,
): string {
  return sha256Fingerprint(`${sourceNodeId}\n${type}\n${targetNodeId}\n${version}`, 'ge_');
}

function uniq<T>(values: Iterable<T>): T[] {
  return Array.from(new Set(values));
}

function reinforceConfidence(current: number): number {
  return Math.min(1.0, current + 0.1 * (1 - current));
}

function liveLatestPredicate(e: GraphEdge): boolean {
  return !e.deleted && !e.stale && e.isLatest;
}

async function loadEdgesForEndpoint(store: GraphStore, nodeId: string): Promise<GraphEdge[]> {
  if (store.queryEdges) {
    return store.queryEdges({ endpointId: nodeId, onlyLatest: true });
  }
  const all = await store.edges.list();
  return all.filter(
    (e) => liveLatestPredicate(e) && (e.sourceNodeId === nodeId || e.targetNodeId === nodeId),
  );
}

/**
 * Load only the latest edges incident to any node in `nodeIds`. Bulk upsert
 * only needs existing edges whose key (`source|type|target`) could collide
 * with an input, and every such edge's endpoints are in the batch — so
 * scanning the whole edge table per call is quadratic over a growing corpus.
 * With an indexed `queryEdges` this is one lookup per distinct endpoint; the
 * in-memory fallback still scans once but only the caller with no index pays it.
 */
async function loadLatestEdgesForEndpoints(
  store: GraphStore,
  nodeIds: Set<string>,
): Promise<GraphEdge[]> {
  if (nodeIds.size === 0) return [];
  if (store.queryEdges) {
    const seen = new Set<string>();
    const out: GraphEdge[] = [];
    for (const nodeId of nodeIds) {
      const edges = await store.queryEdges({ endpointId: nodeId, onlyLatest: true });
      for (const e of edges) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        out.push(e);
      }
    }
    return out;
  }
  const all = await store.edges.list();
  return all.filter(
    (e) =>
      liveLatestPredicate(e) && (nodeIds.has(e.sourceNodeId) || nodeIds.has(e.targetNodeId)),
  );
}

function mergeNodeWithExisting(
  existing: GraphNode,
  input: NodeUpsertInput,
  now: string,
): GraphNode {
  const merged: GraphNode = {
    ...existing,
    properties: { ...existing.properties, ...(input.properties ?? {}) },
    sourceIds: uniq([...existing.sourceIds, ...(input.sourceIds ?? [])]),
    tags: uniq([...existing.tags, ...(input.tags ?? [])]),
    aliases: input.aliases?.length
      ? uniq([...(existing.aliases ?? []), ...input.aliases])
      : existing.aliases,
    project: existing.project ?? input.project,
    confidence: reinforceConfidence(existing.confidence),
    reinforcements: existing.reinforcements + 1,
    lastReinforcedAt: now,
    updatedAt: now,
    stale: false,
  };
  return merged;
}

function newNode(input: NodeUpsertInput, id: string, now: string): GraphNode {
  return {
    id,
    type: input.type,
    name: input.name,
    properties: { ...(input.properties ?? {}) },
    sourceIds: input.sourceIds ? uniq(input.sourceIds) : [],
    aliases: input.aliases ? uniq(input.aliases) : undefined,
    project: input.project,
    tags: input.tags ? uniq(input.tags) : [],
    confidence: input.confidence ?? DEFAULT_NODE_CONFIDENCE,
    reinforcements: 0,
    decayRate: DEFAULT_NODE_DECAY,
    provenance: input.provenance ?? DEFAULT_PROVENANCE,
    createdAt: now,
    updatedAt: now,
  };
}

export async function upsertNode(store: GraphStore, input: NodeUpsertInput): Promise<GraphNode> {
  const id = nodeIdFor(input.type, input.name, input.project);
  const existing = await store.nodes.get(id);
  const now = new Date().toISOString();

  if (existing && !existing.deleted) {
    const merged = mergeNodeWithExisting(existing, input, now);
    await store.nodes.set(id, merged);
    recordAudit('graph_node_reinforce', id, 'system', {
      confidence: merged.confidence,
      reinforcements: merged.reinforcements,
    });
    return merged;
  }

  const node = newNode(input, id, now);
  await store.nodes.set(id, node);
  recordAudit('graph_node_create', id, 'system', {
    type: node.type,
    name: node.name,
    provenance: node.provenance,
  });
  return node;
}

export async function upsertNodes(
  store: GraphStore,
  inputs: NodeUpsertInput[],
): Promise<GraphNode[]> {
  if (inputs.length === 0) return [];
  const ids = inputs.map((i) => nodeIdFor(i.type, i.name, i.project));
  const existing = new Map<string, GraphNode>();
  for (let i = 0; i < ids.length; i++) {
    const node = await store.nodes.get(ids[i]);
    if (node) existing.set(ids[i], node);
  }

  const now = new Date().toISOString();
  const toWrite: Array<[string, GraphNode]> = [];
  const result: GraphNode[] = [];

  for (let i = 0; i < inputs.length; i++) {
    const id = ids[i];
    const input = inputs[i];
    const prev = existing.get(id);
    let node: GraphNode;
    if (prev && !prev.deleted) {
      node = mergeNodeWithExisting(prev, input, now);
    } else {
      node = newNode(input, id, now);
    }
    existing.set(id, node);
    toWrite.push([id, node]);
    result.push(node);
  }

  const flush = (): void => {
    void store.nodes.setMany(toWrite);
  };
  if (store.transaction) store.transaction(flush);
  else await store.nodes.setMany(toWrite);

  recordAudit('graph_node_upsert_bulk', `${inputs.length}`, 'system', { count: inputs.length });
  return result;
}

export async function getNode(store: GraphStore, id: string): Promise<GraphNode | null> {
  return store.nodes.get(id);
}

export async function reinforceNode(store: GraphStore, id: string): Promise<GraphNode | null> {
  const node = await store.nodes.get(id);
  if (!node || node.deleted) return null;
  const now = new Date().toISOString();
  node.confidence = reinforceConfidence(node.confidence);
  node.reinforcements++;
  node.lastReinforcedAt = now;
  node.updatedAt = now;
  await store.nodes.set(id, node);
  recordAudit('graph_node_reinforce', id, 'system', {
    confidence: node.confidence,
    reinforcements: node.reinforcements,
  });
  return node;
}

/**
 * Confidence an edge starts with when the writer gives none: how far the
 * source is trusted to state a true relation. `weight` (relation strength) is
 * independent and keeps its own default.
 */
export const EDGE_CONFIDENCE_PRIOR: Record<GraphProvenance, number> = {
  manual: 0.9,
  import: 0.7,
  consolidation: 0.6,
  llm: 0.6,
  heuristic: 0.3,
};

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/** Repeat evidence: an explicit confidence combines as independent (noisy-or). */
function combineConfidence(current: number, incoming: number | undefined): number {
  if (incoming === undefined) return reinforceConfidence(current);
  return clamp01(1 - (1 - current) * (1 - clamp01(incoming)));
}

function edgeKey(e: Pick<GraphEdge, 'sourceNodeId' | 'type' | 'targetNodeId'>): string {
  return `${e.sourceNodeId}|${e.type}|${e.targetNodeId}`;
}

/** Latest live edges by key and by source, updated as a write plan lands. */
class EdgeWorkingSet {
  private readonly byKey = new Map<string, GraphEdge>();
  private readonly bySource = new Map<string, Map<string, GraphEdge>>();

  constructor(edges: Iterable<GraphEdge>) {
    for (const e of edges) if (!e.deleted && e.isLatest) this.put(e);
  }

  get(key: string): GraphEdge | undefined {
    return this.byKey.get(key);
  }

  put(e: GraphEdge): void {
    const key = edgeKey(e);
    this.byKey.set(key, e);
    let bucket = this.bySource.get(e.sourceNodeId);
    if (!bucket) {
      bucket = new Map();
      this.bySource.set(e.sourceNodeId, bucket);
    }
    bucket.set(key, e);
  }

  fromSource(sourceNodeId: string): Iterable<GraphEdge> {
    return this.bySource.get(sourceNodeId)?.values() ?? [];
  }
}

function newEdge(
  input: EdgeUpsertInput,
  id: string,
  now: string,
  version = 1,
  reinforcements = 0,
  confidence?: number,
): GraphEdge {
  return {
    id,
    type: input.type,
    sourceNodeId: input.sourceNodeId,
    targetNodeId: input.targetNodeId,
    weight: Math.max(0, Math.min(1, input.weight ?? DEFAULT_EDGE_WEIGHT)),
    sourceIds: input.sourceIds ? uniq(input.sourceIds) : [],
    context: input.context,
    confidence: clamp01(
      confidence ??
        input.confidence ??
        EDGE_CONFIDENCE_PRIOR[input.provenance ?? DEFAULT_PROVENANCE] ??
        DEFAULT_EDGE_CONFIDENCE,
    ),
    reinforcements,
    decayRate: DEFAULT_EDGE_DECAY,
    provenance: input.provenance ?? DEFAULT_PROVENANCE,
    createdAt: now,
    updatedAt: now,
    lastReinforcedAt: reinforcements > 0 ? now : undefined,
    tcommit: now,
    tvalid: input.tvalid,
    tvalidEnd: input.tvalidEnd,
    version,
    isLatest: true,
  };
}

interface PreparedSupersede {
  oldEdge: GraphEdge;
  archivedOld: GraphEdge;
  newEdge: GraphEdge;
}

function prepareEdgeUpsert(
  input: EdgeUpsertInput,
  existing: GraphEdge | undefined,
  now: string,
):
  | { kind: 'create'; edge: GraphEdge }
  | { kind: 'reinforce'; edge: GraphEdge }
  | { kind: 'supersede'; payload: PreparedSupersede } {
  if (!existing) {
    const id = edgeIdFor(input.sourceNodeId, input.type, input.targetNodeId, 1);
    return { kind: 'create', edge: newEdge(input, id, now, 1, 0) };
  }

  const hasNewContext =
    input.context !== undefined ||
    (input.tvalid !== undefined && input.tvalid !== existing.tvalid) ||
    (input.tvalidEnd !== undefined && input.tvalidEnd !== existing.tvalidEnd);

  if (hasNewContext) {
    const newVersion = existing.version + 1;
    const newId = edgeIdFor(input.sourceNodeId, input.type, input.targetNodeId, newVersion);
    const archivedOld: GraphEdge = {
      ...existing,
      isLatest: false,
      supersededBy: newId,
      tvalidEnd: existing.tvalidEnd || now,
      updatedAt: now,
    };
    const merged: GraphEdge = {
      id: newId,
      type: input.type,
      sourceNodeId: input.sourceNodeId,
      targetNodeId: input.targetNodeId,
      weight: input.weight ?? existing.weight,
      sourceIds: uniq([...existing.sourceIds, ...(input.sourceIds ?? [])]),
      context: input.context ?? existing.context,
      confidence: combineConfidence(existing.confidence, input.confidence),
      reinforcements: existing.reinforcements + 1,
      decayRate: existing.decayRate,
      provenance: input.provenance ?? existing.provenance,
      createdAt: now,
      updatedAt: now,
      lastReinforcedAt: now,
      tcommit: now,
      tvalid: input.tvalid ?? existing.tvalid,
      tvalidEnd: input.tvalidEnd,
      version: newVersion,
      isLatest: true,
    };
    return { kind: 'supersede', payload: { oldEdge: existing, archivedOld, newEdge: merged } };
  }

  const reinforced: GraphEdge = {
    ...existing,
    sourceIds: uniq([...existing.sourceIds, ...(input.sourceIds ?? [])]),
    weight:
      input.weight !== undefined
        ? input.weight
        : Math.min(1.0, existing.weight + 0.1 * (1 - existing.weight)),
    confidence: combineConfidence(existing.confidence, input.confidence),
    reinforcements: existing.reinforcements + 1,
    lastReinforcedAt: now,
    updatedAt: now,
    stale: false,
  };
  return { kind: 'reinforce', edge: reinforced };
}

export interface EdgeUpsertOptions {
  /**
   * Conflict resolution against live edges sharing the input's source (see
   * `graph/conflicts.ts`). On by default; `false` restores plain
   * create / reinforce / supersede-by-key behaviour.
   */
  conflicts?: EdgeConflictOptions | false;
}

const DEFAULT_CONFLICT_CONFIG = resolveConflictConfig();

function conflictConfigOf(opts: EdgeUpsertOptions): ResolvedConflictConfig | undefined {
  if (opts.conflicts === false) return undefined;
  return opts.conflicts ? resolveConflictConfig(opts.conflicts) : DEFAULT_CONFLICT_CONFIG;
}

interface PlannedAudit {
  event: string;
  id: string;
  data: Record<string, unknown>;
}

interface EdgeWritePlan {
  result: GraphEdge;
  edgeWrites: Array<[string, GraphEdge]>;
  historyWrites: Array<[string, GraphEdge]>;
  audits: PlannedAudit[];
}

/** New version of `edge` whose valid-time ends at `end`; the prior version is archived. */
function expireEdge(
  edge: GraphEdge,
  end: string,
  mark: EdgeConflictMark,
  now: string,
): { archivedOld: GraphEdge; expired: GraphEdge } {
  const version = edge.version + 1;
  const id = edgeIdFor(edge.sourceNodeId, edge.type, edge.targetNodeId, version);
  const archivedOld: GraphEdge = {
    ...edge,
    isLatest: false,
    supersededBy: id,
    tvalidEnd: edge.tvalidEnd || now,
    updatedAt: now,
  };
  const expired = withConflictMark(
    {
      ...edge,
      id,
      version,
      isLatest: true,
      supersededBy: undefined,
      tvalidEnd: end,
      tcommit: now,
      createdAt: now,
      updatedAt: now,
    },
    mark,
  );
  return { archivedOld, expired };
}

/** Re-assertion of a fact a conflict had ended: a fresh, open-ended version. */
function reviveEdge(
  input: EdgeUpsertInput,
  existing: GraphEdge,
  now: string,
): { archivedOld: GraphEdge; revived: GraphEdge } {
  const version = existing.version + 1;
  const id = edgeIdFor(input.sourceNodeId, input.type, input.targetNodeId, version);
  const archivedOld: GraphEdge = { ...existing, isLatest: false, supersededBy: id, updatedAt: now };
  const revived = withoutConflictMark({
    ...existing,
    id,
    version,
    isLatest: true,
    supersededBy: undefined,
    weight: input.weight ?? existing.weight,
    sourceIds: uniq([...existing.sourceIds, ...(input.sourceIds ?? [])]),
    context: input.context ?? existing.context,
    confidence: combineConfidence(existing.confidence, input.confidence),
    reinforcements: existing.reinforcements + 1,
    provenance: input.provenance ?? existing.provenance,
    createdAt: now,
    updatedAt: now,
    lastReinforcedAt: now,
    tcommit: now,
    tvalid: input.tvalid ?? now,
    tvalidEnd: input.tvalidEnd,
    stale: false,
  });
  return { archivedOld, revived };
}

/**
 * Everything one input writes: its own create / reinforce / supersede, plus
 * any edges a conflict ends or demotes. Pure over `working`, which it updates
 * so the next input in a batch sees this one's outcome.
 */
function planEdgeWrite(
  input: EdgeUpsertInput,
  working: EdgeWorkingSet,
  now: string,
  cfg: ResolvedConflictConfig | undefined,
  ambiguous: boolean,
): EdgeWritePlan {
  const nowMs = Date.parse(now);
  const edgeWrites: Array<[string, GraphEdge]> = [];
  const historyWrites: Array<[string, GraphEdge]> = [];
  const audits: PlannedAudit[] = [];
  const existing = working.get(edgeKey(input));
  const historical = isHistoricalInput(input, nowMs);
  let result: GraphEdge;

  if (
    cfg &&
    existing &&
    !historical &&
    conflictMarkOf(existing)?.kind === 'superseded' &&
    isEdgeExpired(existing, nowMs)
  ) {
    const { archivedOld, revived } = reviveEdge(input, existing, now);
    edgeWrites.push([existing.id, archivedOld]);
    historyWrites.push([existing.id, archivedOld]);
    result = revived;
    audits.push({
      event: 'graph_edge_conflict_revive',
      id: revived.id,
      data: { previousId: existing.id, version: revived.version },
    });
  } else {
    const prepared = prepareEdgeUpsert(input, existing, now);
    if (prepared.kind === 'create') {
      result = prepared.edge;
      audits.push({
        event: 'graph_edge_create',
        id: result.id,
        data: { type: result.type, provenance: result.provenance },
      });
    } else if (prepared.kind === 'reinforce') {
      result = prepared.edge;
      audits.push({
        event: 'graph_edge_reinforce',
        id: result.id,
        data: { confidence: result.confidence, weight: result.weight },
      });
    } else {
      const { oldEdge, archivedOld, newEdge: merged } = prepared.payload;
      edgeWrites.push([oldEdge.id, archivedOld]);
      historyWrites.push([oldEdge.id, archivedOld]);
      result = merged;
      audits.push({
        event: 'graph_edge_supersede',
        id: merged.id,
        data: { previousId: oldEdge.id, version: merged.version },
      });
    }
  }

  if (cfg && !historical) {
    if (ambiguous) {
      result = withConflictMark(result, {
        kind: 'contested',
        rule: 'batch:ambiguous',
        counterpartIds: [],
        reason: 'contradicting claims in one batch with no valid-time order',
        at: now,
      });
    } else {
      const found = detectEdgeConflicts(result, working.fromSource(result.sourceNodeId), cfg, nowMs);
      for (const c of found) {
        const incumbent = c.existing;
        if (c.kind === 'exclusive' && validTimeOrder(result, incumbent) === -1) {
          // The input states an older fact than the live one: record it as ended.
          result = withConflictMark(
            { ...result, tvalidEnd: incumbent.tvalid },
            {
              kind: 'superseded',
              rule: c.rule,
              counterpartIds: [incumbent.id],
              reason: `valid-time ${result.tvalid} precedes ${incumbent.tvalid}`,
              at: now,
            },
          );
          audits.push({
            event: 'graph_edge_conflict_superseded',
            id: result.id,
            data: { rule: c.rule, by: incumbent.id, reason: 'older valid-time' },
          });
          break;
        }
        const rejection = challengeRejection(result, incumbent, cfg);
        if (rejection) {
          result = withConflictMark(result, {
            kind: 'contested',
            rule: c.rule,
            counterpartIds: [incumbent.id],
            reason: rejection,
            at: now,
          });
          audits.push({
            event: 'graph_edge_conflict_contested',
            id: result.id,
            data: { rule: c.rule, incumbent: incumbent.id, reason: rejection },
          });
          continue;
        }
        if (c.kind === 'exclusive') {
          const { archivedOld, expired } = expireEdge(
            incumbent,
            result.tvalid ?? now,
            {
              kind: 'superseded',
              rule: c.rule,
              counterpartIds: [result.id],
              reason: `newer ${result.type} claim`,
              at: now,
            },
            now,
          );
          edgeWrites.push([incumbent.id, archivedOld], [expired.id, expired]);
          historyWrites.push([incumbent.id, archivedOld]);
          working.put(expired);
          result = withConflictMark(result, {
            kind: 'supersedes',
            rule: c.rule,
            counterpartIds: [expired.id],
            reason: `ends ${incumbent.type} claim`,
            at: now,
          });
          audits.push({
            event: 'graph_edge_conflict_supersede',
            id: result.id,
            data: { rule: c.rule, ended: expired.id, previousId: incumbent.id },
          });
        } else {
          const demoted = withConflictMark(
            {
              ...incumbent,
              weight: Math.round(incumbent.weight * cfg.oppositeWeightFactor * 1000) / 1000,
              updatedAt: now,
            },
            {
              kind: 'opposed',
              rule: c.rule,
              counterpartIds: [result.id],
              reason: `newer ${result.type} claim`,
              at: now,
            },
          );
          edgeWrites.push([demoted.id, demoted]);
          working.put(demoted);
          result = withConflictMark(result, {
            kind: 'opposes',
            rule: c.rule,
            counterpartIds: [incumbent.id],
            reason: `contradicts ${incumbent.type} claim`,
            at: now,
          });
          audits.push({
            event: 'graph_edge_conflict_oppose',
            id: result.id,
            data: { rule: c.rule, demoted: incumbent.id, weight: demoted.weight },
          });
        }
      }
      // A re-asserted fact whose rival is gone no longer stands contested.
      const mark = conflictMarkOf(result);
      if (found.length === 0 && mark && (mark.kind === 'contested' || mark.kind === 'opposed')) {
        result = withoutConflictMark(result);
      }
    }
  }

  edgeWrites.push([result.id, result]);
  working.put(result);
  return { result, edgeWrites, historyWrites, audits };
}

/** Batch inputs that contradict each other with no valid-time to order them. */
function ambiguousInputs(
  inputs: EdgeUpsertInput[],
  cfg: ResolvedConflictConfig,
  nowMs: number,
): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < inputs.length; i++) {
    if (isHistoricalInput(inputs[i], nowMs)) continue;
    for (let j = i + 1; j < inputs.length; j++) {
      if (isHistoricalInput(inputs[j], nowMs)) continue;
      if (!inputsConflict(inputs[i], inputs[j], cfg)) continue;
      if (validTimeOrder(inputs[i], inputs[j]) !== undefined) continue;
      out.add(i);
      out.add(j);
    }
  }
  return out;
}

/** Point each ambiguous batch edge at the batch edges it contradicts. */
function linkAmbiguous(
  results: GraphEdge[],
  ambiguous: Set<number>,
  cfg: ResolvedConflictConfig,
  edgeWrites: Array<[string, GraphEdge]>,
  working: EdgeWorkingSet,
): void {
  for (const i of ambiguous) {
    const counterpartIds: string[] = [];
    for (const j of ambiguous) {
      if (i !== j && inputsConflict(results[i], results[j], cfg)) counterpartIds.push(results[j].id);
    }
    const current = working.get(edgeKey(results[i])) ?? results[i];
    const mark = conflictMarkOf(current);
    if (!mark) continue;
    const linked = withConflictMark(current, { ...mark, counterpartIds });
    edgeWrites.push([linked.id, linked]);
    working.put(linked);
  }
}

/** Collapse repeated writes to one id, keeping the final value. */
function lastWriteWins(writes: Array<[string, GraphEdge]>): Array<[string, GraphEdge]> {
  return Array.from(new Map(writes));
}

export async function upsertEdge(
  store: GraphStore,
  input: EdgeUpsertInput,
  opts: EdgeUpsertOptions = {},
): Promise<GraphEdge> {
  if (!input.sourceNodeId || !input.targetNodeId) {
    throw new Error('upsertEdge: sourceNodeId and targetNodeId are required');
  }
  if (input.sourceNodeId === input.targetNodeId) {
    throw new Error('upsertEdge: self-loops are not supported');
  }

  const now = new Date().toISOString();
  // Every conflict shares the input's source, so its incident edges suffice.
  const working = new EdgeWorkingSet(await loadEdgesForEndpoint(store, input.sourceNodeId));
  const plan = planEdgeWrite(input, working, now, conflictConfigOf(opts), false);
  const edgeWrites = lastWriteWins(plan.edgeWrites);
  const historyWrites = plan.historyWrites;

  if (historyWrites.length === 0 && edgeWrites.length === 1) {
    await store.edges.set(plan.result.id, plan.result);
  } else {
    const runWrites = (): void => {
      void store.edges.setMany(edgeWrites);
      if (store.history && historyWrites.length > 0) void store.history.setMany(historyWrites);
    };
    if (store.transaction) store.transaction(runWrites);
    else {
      await store.edges.setMany(edgeWrites);
      if (store.history && historyWrites.length > 0) await store.history.setMany(historyWrites);
    }
  }
  for (const a of plan.audits) recordAudit(a.event, a.id, 'system', a.data);
  return plan.result;
}

export async function upsertEdges(
  store: GraphStore,
  inputs: EdgeUpsertInput[],
  opts: EdgeUpsertOptions = {},
): Promise<GraphEdge[]> {
  if (inputs.length === 0) return [];
  for (const input of inputs) {
    if (!input.sourceNodeId || !input.targetNodeId) {
      throw new Error('upsertEdges: sourceNodeId and targetNodeId are required');
    }
    if (input.sourceNodeId === input.targetNodeId) {
      throw new Error('upsertEdges: self-loops are not supported');
    }
  }
  // Only edges incident to the batch's endpoints can collide with an input's
  // key — loading the entire edge table here is quadratic over a growing graph.
  const endpointIds = new Set<string>();
  for (const input of inputs) {
    endpointIds.add(input.sourceNodeId);
    endpointIds.add(input.targetNodeId);
  }
  const working = new EdgeWorkingSet(await loadLatestEdgesForEndpoints(store, endpointIds));

  const now = new Date().toISOString();
  const cfg = conflictConfigOf(opts);
  const ambiguous = cfg ? ambiguousInputs(inputs, cfg, Date.parse(now)) : new Set<number>();
  const edgeWrites: Array<[string, GraphEdge]> = [];
  const historyWrites: Array<[string, GraphEdge]> = [];
  const audits: PlannedAudit[] = [];
  const results: GraphEdge[] = [];

  for (let i = 0; i < inputs.length; i++) {
    const plan = planEdgeWrite(inputs[i], working, now, cfg, ambiguous.has(i));
    edgeWrites.push(...plan.edgeWrites);
    historyWrites.push(...plan.historyWrites);
    audits.push(...plan.audits.filter((a) => a.event.startsWith('graph_edge_conflict')));
    results.push(plan.result);
  }
  if (cfg && ambiguous.size > 0) linkAmbiguous(results, ambiguous, cfg, edgeWrites, working);
  const finalWrites = lastWriteWins(edgeWrites);

  const runWrites = (): void => {
    void store.edges.setMany(finalWrites);
    if (store.history && historyWrites.length > 0) {
      void store.history.setMany(historyWrites);
    }
  };
  if (store.transaction) store.transaction(runWrites);
  else {
    await store.edges.setMany(finalWrites);
    if (store.history && historyWrites.length > 0) {
      await store.history.setMany(historyWrites);
    }
  }
  recordAudit('graph_edge_upsert_bulk', `${inputs.length}`, 'system', {
    count: inputs.length,
    superseded: historyWrites.length,
  });
  for (const a of audits) recordAudit(a.event, a.id, 'system', a.data);
  // A later input may rewrite an earlier result (demotion, supersede); return
  // each id's final state.
  const finalById = new Map(finalWrites);
  return results.map((r) => finalById.get(r.id) ?? r);
}

export async function getEdge(store: GraphStore, id: string): Promise<GraphEdge | null> {
  return store.edges.get(id);
}

export async function reinforceEdge(store: GraphStore, id: string): Promise<GraphEdge | null> {
  const edge = await store.edges.get(id);
  if (!edge || edge.deleted) return null;
  const now = new Date().toISOString();
  edge.confidence = reinforceConfidence(edge.confidence);
  edge.weight = Math.min(1.0, edge.weight + 0.1 * (1 - edge.weight));
  edge.reinforcements++;
  edge.lastReinforcedAt = now;
  edge.updatedAt = now;
  await store.edges.set(id, edge);
  recordAudit('graph_edge_reinforce', id, 'system', {
    confidence: edge.confidence,
    weight: edge.weight,
  });
  return edge;
}

export async function deleteNode(store: GraphStore, id: string): Promise<boolean> {
  const node = await store.nodes.get(id);
  if (!node || node.deleted) return false;
  const now = new Date().toISOString();
  node.deleted = true;
  node.deletedAt = now;
  node.updatedAt = now;

  const incident = store.queryEdges
    ? await store.queryEdges({ endpointId: id, includeStale: true })
    : (await store.edges.list()).filter(
        (e) => !e.deleted && (e.sourceNodeId === id || e.targetNodeId === id),
      );

  const stale: Array<[string, GraphEdge]> = [];
  for (const edge of incident) {
    if (edge.deleted) continue;
    edge.stale = true;
    edge.updatedAt = now;
    stale.push([edge.id, edge]);
  }

  const runWrites = (): void => {
    void store.nodes.set(id, node);
    if (stale.length > 0) void store.edges.setMany(stale);
  };
  if (store.transaction) store.transaction(runWrites);
  else {
    await store.nodes.set(id, node);
    if (stale.length > 0) await store.edges.setMany(stale);
  }
  recordAudit('graph_node_soft_delete', id, 'system');
  return true;
}

export async function deleteEdge(store: GraphStore, id: string): Promise<boolean> {
  const edge = await store.edges.get(id);
  if (!edge || edge.deleted) return false;
  const now = new Date().toISOString();
  edge.deleted = true;
  edge.deletedAt = now;
  edge.updatedAt = now;
  await store.edges.set(id, edge);
  recordAudit('graph_edge_soft_delete', id, 'system');
  return true;
}

export async function getNeighbors(
  store: GraphStore,
  query: NeighborQuery,
): Promise<{ edges: GraphEdge[]; nodes: GraphNode[] }> {
  const { nodeId, edgeTypes, direction = 'both', limit } = query;

  let filtered: GraphEdge[];
  if (store.queryEdges) {
    const base =
      direction === 'outgoing'
        ? { sourceNodeId: nodeId }
        : direction === 'incoming'
          ? { targetNodeId: nodeId }
          : { endpointId: nodeId };
    filtered = await store.queryEdges({
      ...base,
      types: edgeTypes,
      onlyLatest: true,
    });
  } else {
    const allEdges = await store.edges.list();
    filtered = allEdges.filter((e) => {
      if (!liveLatestPredicate(e)) return false;
      if (edgeTypes && edgeTypes.length > 0 && !edgeTypes.includes(e.type)) return false;
      if (direction === 'outgoing') return e.sourceNodeId === nodeId;
      if (direction === 'incoming') return e.targetNodeId === nodeId;
      return e.sourceNodeId === nodeId || e.targetNodeId === nodeId;
    });
  }

  const sliced = limit !== undefined ? filtered.slice(0, limit) : filtered;
  const neighborIds = new Set<string>();
  for (const edge of sliced) {
    if (edge.sourceNodeId !== nodeId) neighborIds.add(edge.sourceNodeId);
    if (edge.targetNodeId !== nodeId) neighborIds.add(edge.targetNodeId);
  }

  const nodes: GraphNode[] = [];
  for (const nid of neighborIds) {
    const n = await store.nodes.get(nid);
    if (n && !n.deleted) nodes.push(n);
  }

  return { edges: sliced, nodes };
}

export async function subgraph(store: GraphStore, query: SubgraphQuery): Promise<Subgraph> {
  const { startNodeId, edgeTypes, nodeTypes, limit, includeStart = true } = query;
  const maxDepth = Math.min(query.maxDepth ?? 2, MAX_SUBGRAPH_DEPTH);

  const visited = new Set<string>();
  const collectedNodes = new Map<string, GraphNode>();
  const collectedEdges = new Map<string, GraphEdge>();
  const queue: Array<{ nodeId: string; depth: number }> = [{ nodeId: startNodeId, depth: 0 }];
  let reachedDepth = 0;

  while (queue.length > 0) {
    if (limit !== undefined && collectedNodes.size >= limit) break;
    const { nodeId, depth } = queue.shift()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    reachedDepth = Math.max(reachedDepth, depth);

    const node = await store.nodes.get(nodeId);
    if (!node || node.deleted) continue;
    if (nodeTypes && nodeTypes.length > 0 && !nodeTypes.includes(node.type)) continue;
    if (depth > 0 || includeStart) collectedNodes.set(nodeId, node);

    if (depth >= maxDepth) continue;
    const neighbors = store.queryEdges
      ? await store.queryEdges({ endpointId: nodeId, types: edgeTypes, onlyLatest: true })
      : (await store.edges.list()).filter(
          (e) =>
            liveLatestPredicate(e) &&
            (e.sourceNodeId === nodeId || e.targetNodeId === nodeId) &&
            (!edgeTypes || edgeTypes.length === 0 || edgeTypes.includes(e.type)),
        );

    for (const edge of neighbors) {
      collectedEdges.set(edge.id, edge);
      const nextId = edge.sourceNodeId === nodeId ? edge.targetNodeId : edge.sourceNodeId;
      if (!visited.has(nextId)) queue.push({ nodeId: nextId, depth: depth + 1 });
    }
  }

  return {
    nodes: Array.from(collectedNodes.values()),
    edges: Array.from(collectedEdges.values()),
    depth: reachedDepth,
  };
}

export async function decaySweep(
  store: GraphStore,
  now = Date.now(),
): Promise<GraphDecaySweepResult> {
  const nodes = await store.nodes.list();
  const edges = await store.edges.list();
  const dirtyNodes: Array<[string, GraphNode]> = [];
  const dirtyEdges: Array<[string, GraphEdge]> = [];
  let nodesDecayed = 0;
  let nodesSoftDeleted = 0;
  let edgesDecayed = 0;
  let edgesSoftDeleted = 0;
  let edgesExpiredAccelerated = 0;

  for (const node of nodes) {
    if (node.deleted) continue;
    const baseline = node.lastDecayedAt || node.lastReinforcedAt || node.createdAt;
    const weeksSince = (now - new Date(baseline).getTime()) / MS_PER_WEEK;
    if (weeksSince < 1) continue;

    const before = node.confidence;
    const decay = node.decayRate * weeksSince;
    const after = Math.max(CONFIDENCE_FLOOR, node.confidence - decay);
    node.confidence = Math.round(after * 1000) / 1000;
    node.lastDecayedAt = new Date(now).toISOString();
    node.updatedAt = node.lastDecayedAt;
    nodesDecayed++;

    if (node.confidence <= 0.1 && node.reinforcements === 0) {
      node.deleted = true;
      node.deletedAt = node.lastDecayedAt;
      nodesSoftDeleted++;
      recordAudit('graph_node_soft_delete', node.id, 'system', {
        before,
        after: node.confidence,
        reason: 'decay-sweep',
      });
    } else {
      recordAudit('graph_node_decay', node.id, 'system', { before, after: node.confidence });
    }
    dirtyNodes.push([node.id, node]);
  }

  for (const edge of edges) {
    if (edge.deleted) continue;
    const baseline = edge.lastDecayedAt || edge.lastReinforcedAt || edge.createdAt;
    const weeksSince = (now - new Date(baseline).getTime()) / MS_PER_WEEK;
    if (weeksSince < 1) continue;

    const before = edge.confidence;
    // Bitemporal decay: an edge whose valid-time has ended (tvalidEnd < now)
    // states a fact that is no longer true, so it decays faster. Edges without
    // tvalidEnd keep the plain rate — expired stays undefined-safe and the
    // multiplier is 1, so their arithmetic is byte-for-byte the prior path.
    const expired = edge.tvalidEnd !== undefined && new Date(edge.tvalidEnd).getTime() < now;
    const decay = edge.decayRate * weeksSince * (expired ? EXPIRED_EDGE_DECAY_MULTIPLIER : 1);
    const after = Math.max(CONFIDENCE_FLOOR, edge.confidence - decay);
    edge.confidence = Math.round(after * 1000) / 1000;
    edge.weight = Math.max(CONFIDENCE_FLOOR, Math.round((edge.weight - decay * 0.5) * 1000) / 1000);
    edge.lastDecayedAt = new Date(now).toISOString();
    edge.updatedAt = edge.lastDecayedAt;
    edgesDecayed++;
    if (expired) edgesExpiredAccelerated++;

    if (edge.confidence <= 0.1 && edge.reinforcements === 0) {
      edge.deleted = true;
      edge.deletedAt = edge.lastDecayedAt;
      edgesSoftDeleted++;
      recordAudit('graph_edge_soft_delete', edge.id, 'system', {
        before,
        after: edge.confidence,
        reason: expired ? 'decay-sweep-expired' : 'decay-sweep',
      });
    } else {
      recordAudit('graph_edge_decay', edge.id, 'system', {
        before,
        after: edge.confidence,
        expired,
      });
    }
    dirtyEdges.push([edge.id, edge]);
  }

  const runWrites = (): void => {
    if (dirtyNodes.length > 0) void store.nodes.setMany(dirtyNodes);
    if (dirtyEdges.length > 0) void store.edges.setMany(dirtyEdges);
  };
  if (store.transaction) store.transaction(runWrites);
  else {
    if (dirtyNodes.length > 0) await store.nodes.setMany(dirtyNodes);
    if (dirtyEdges.length > 0) await store.edges.setMany(dirtyEdges);
  }

  return {
    nodesDecayed,
    nodesSoftDeleted,
    edgesDecayed,
    edgesSoftDeleted,
    edgesExpiredAccelerated,
    totalNodes: nodes.length,
    totalEdges: edges.length,
  };
}
