import type { EdgeUpsertInput, GraphEdge, GraphEdgeType, GraphProvenance } from './types';

/**
 * Graph edge conflict rules — pure, no IO.
 *
 * Two shapes of contradiction are recognised among live edges that share a
 * source node:
 *   - exclusive: a relation that holds for one target at a time (`works_at`).
 *     A newer claim ends the older one's valid-time instead of coexisting.
 *   - opposite: two relation types that cannot both hold for the same pair
 *     (`prefers` vs `rejected`). Both stay live; the older side is demoted.
 *
 * "Newer" is valid-time first (`tvalid`), write order second, so a late write
 * of an old fact cannot displace the current one. A challenger that is less
 * trusted than the incumbent (provenance rank) or below
 * `minChallengeConfidence` is only marked `contested` — untrusted sources
 * never overwrite trusted facts.
 */

export type EdgeConflictKind = 'superseded' | 'supersedes' | 'contested' | 'opposed' | 'opposes';

/** Stored on `GraphEdge.context.conflict`; explains why the edge was touched. */
export interface EdgeConflictMark {
  kind: EdgeConflictKind;
  /** e.g. `exclusive:works_at`, `opposite:prefers/rejected`, `batch:ambiguous`. */
  rule: string;
  /** Edges on the other side of the conflict. */
  counterpartIds: string[];
  reason: string;
  at: string;
}

export interface GraphConflictRules {
  exclusive: GraphEdgeType[];
  opposites: Array<[GraphEdgeType, GraphEdgeType]>;
}

export const DEFAULT_GRAPH_CONFLICT_RULES: GraphConflictRules = {
  exclusive: ['works_at', 'located_in'],
  opposites: [
    ['prefers', 'rejected'],
    ['prefers', 'avoids'],
  ],
};

export interface EdgeConflictOptions {
  rules?: Partial<GraphConflictRules>;
  /** A challenger below this confidence cannot win. Default 0.5. */
  minChallengeConfidence?: number;
  /** Weight multiplier for the older side of an opposite pair. Default 0.5. */
  oppositeWeightFactor?: number;
}

/** Trust rank used by the challenger guard; higher wins. */
export const PROVENANCE_TRUST: Record<GraphProvenance, number> = {
  manual: 4,
  import: 3,
  consolidation: 2,
  llm: 1,
  heuristic: 0,
};

/** Kinds that mean "this edge no longer states the current truth". */
export const DEMOTING_CONFLICT_KINDS: ReadonlySet<EdgeConflictKind> = new Set([
  'superseded',
  'contested',
  'opposed',
]);

export interface ResolvedConflictConfig {
  exclusive: ReadonlySet<GraphEdgeType>;
  opposite: ReadonlyMap<GraphEdgeType, ReadonlySet<GraphEdgeType>>;
  minChallengeConfidence: number;
  oppositeWeightFactor: number;
}

export function resolveConflictConfig(opts: EdgeConflictOptions = {}): ResolvedConflictConfig {
  const exclusive = new Set(opts.rules?.exclusive ?? DEFAULT_GRAPH_CONFLICT_RULES.exclusive);
  const opposite = new Map<GraphEdgeType, Set<GraphEdgeType>>();
  for (const [a, b] of opts.rules?.opposites ?? DEFAULT_GRAPH_CONFLICT_RULES.opposites) {
    if (!opposite.has(a)) opposite.set(a, new Set());
    if (!opposite.has(b)) opposite.set(b, new Set());
    opposite.get(a)?.add(b);
    opposite.get(b)?.add(a);
  }
  return {
    exclusive,
    opposite,
    minChallengeConfidence: opts.minChallengeConfidence ?? 0.5,
    oppositeWeightFactor: opts.oppositeWeightFactor ?? 0.5,
  };
}

export function conflictMarkOf(edge: Pick<GraphEdge, 'context'>): EdgeConflictMark | undefined {
  const mark = (edge.context as { conflict?: EdgeConflictMark } | undefined)?.conflict;
  return mark && typeof mark.kind === 'string' ? mark : undefined;
}

export function isEdgeExpired(edge: Pick<GraphEdge, 'tvalidEnd'>, nowMs: number): boolean {
  return edge.tvalidEnd !== undefined && new Date(edge.tvalidEnd).getTime() <= nowMs;
}

/** An input whose valid-time already ended states history, not the current truth. */
export function isHistoricalInput(input: Pick<EdgeUpsertInput, 'tvalidEnd'>, nowMs: number): boolean {
  return input.tvalidEnd !== undefined && new Date(input.tvalidEnd).getTime() <= nowMs;
}

export interface DetectedEdgeConflict {
  kind: 'exclusive' | 'opposite';
  rule: string;
  existing: GraphEdge;
}

type EdgeShape = Pick<GraphEdge, 'type' | 'sourceNodeId' | 'targetNodeId'>;

/**
 * Conflicts between `edge` and live edges in `candidates` that share its
 * source. Expired, deleted, stale and non-latest candidates are ignored, as is
 * the edge's own key.
 */
export function detectEdgeConflicts(
  edge: EdgeShape,
  candidates: Iterable<GraphEdge>,
  cfg: ResolvedConflictConfig,
  nowMs: number,
): DetectedEdgeConflict[] {
  const exclusive = cfg.exclusive.has(edge.type);
  const opposites = cfg.opposite.get(edge.type);
  if (!exclusive && !opposites) return [];
  const out: DetectedEdgeConflict[] = [];
  for (const c of candidates) {
    if (c.sourceNodeId !== edge.sourceNodeId) continue;
    if (c.deleted || c.stale || !c.isLatest || isEdgeExpired(c, nowMs)) continue;
    if (c.type === edge.type && c.targetNodeId === edge.targetNodeId) continue;
    if (exclusive && c.type === edge.type) {
      out.push({ kind: 'exclusive', rule: `exclusive:${edge.type}`, existing: c });
    } else if (opposites?.has(c.type) && c.targetNodeId === edge.targetNodeId) {
      out.push({ kind: 'opposite', rule: `opposite:${c.type}/${edge.type}`, existing: c });
    }
  }
  return out;
}

/** True when two batch inputs contradict each other under `cfg`. */
export function inputsConflict(a: EdgeShape, b: EdgeShape, cfg: ResolvedConflictConfig): boolean {
  if (a.sourceNodeId !== b.sourceNodeId) return false;
  if (a.type === b.type) return cfg.exclusive.has(a.type) && a.targetNodeId !== b.targetNodeId;
  return a.targetNodeId === b.targetNodeId && (cfg.opposite.get(a.type)?.has(b.type) ?? false);
}

/** Valid-time order of two claims; undefined when either side lacks `tvalid` or they tie. */
export function validTimeOrder(
  a: Pick<GraphEdge, 'tvalid'>,
  b: Pick<GraphEdge, 'tvalid'>,
): -1 | 1 | undefined {
  if (!a.tvalid || !b.tvalid) return undefined;
  const ta = new Date(a.tvalid).getTime();
  const tb = new Date(b.tvalid).getTime();
  if (Number.isNaN(ta) || Number.isNaN(tb) || ta === tb) return undefined;
  return ta < tb ? -1 : 1;
}

/** Why `challenger` may not override `incumbent`, or undefined when it may. */
export function challengeRejection(
  challenger: Pick<GraphEdge, 'provenance' | 'confidence'>,
  incumbent: Pick<GraphEdge, 'provenance'>,
  cfg: ResolvedConflictConfig,
): string | undefined {
  const cr = PROVENANCE_TRUST[challenger.provenance] ?? 0;
  const ir = PROVENANCE_TRUST[incumbent.provenance] ?? 0;
  if (cr < ir) return `provenance ${challenger.provenance} < ${incumbent.provenance}`;
  if (challenger.confidence < cfg.minChallengeConfidence) {
    return `confidence ${challenger.confidence} < ${cfg.minChallengeConfidence}`;
  }
  return undefined;
}

/** Merge a mark into an edge's context, unioning counterparts of the same kind. */
export function withConflictMark(edge: GraphEdge, mark: EdgeConflictMark): GraphEdge {
  const prev = conflictMarkOf(edge);
  const counterpartIds =
    prev && prev.kind === mark.kind
      ? Array.from(new Set([...prev.counterpartIds, ...mark.counterpartIds]))
      : mark.counterpartIds;
  return { ...edge, context: { ...(edge.context ?? {}), conflict: { ...mark, counterpartIds } } };
}

/** Drop the conflict mark (used when a superseded fact is asserted again). */
export function withoutConflictMark(edge: GraphEdge): GraphEdge {
  if (!edge.context || !('conflict' in edge.context)) return edge;
  const { conflict: _drop, ...rest } = edge.context as Record<string, unknown>;
  return { ...edge, context: Object.keys(rest).length > 0 ? (rest as GraphEdge['context']) : undefined };
}

/** Why the graph no longer backs a memory; aggregated over the edges it sourced. */
export interface SourceConflict {
  kinds: EdgeConflictKind[];
  rules: string[];
  edgeIds: string[];
  counterpartIds: string[];
}

/**
 * Per source (memory) id: a conflict summary when **every** live edge it
 * backs is superseded / contested / opposed. A memory that still backs one
 * undisputed edge is not flagged — it states at least one current fact.
 * Only latest, non-deleted, non-stale edges count.
 */
export function conflictsBySource(
  edges: Iterable<GraphEdge>,
  sourceIds: Iterable<string>,
  nowMs: number = Date.now(),
): Map<string, SourceConflict> {
  const wanted = new Set(sourceIds);
  const backing = new Map<string, { demoted: GraphEdge[]; clean: number }>();
  for (const e of edges) {
    if (e.deleted || e.stale || !e.isLatest) continue;
    const mark = conflictMarkOf(e);
    const demoting =
      (mark !== undefined && DEMOTING_CONFLICT_KINDS.has(mark.kind)) || isEdgeExpired(e, nowMs);
    for (const sid of e.sourceIds) {
      if (!wanted.has(sid)) continue;
      let b = backing.get(sid);
      if (!b) {
        b = { demoted: [], clean: 0 };
        backing.set(sid, b);
      }
      if (demoting) b.demoted.push(e);
      else b.clean++;
    }
  }
  const out = new Map<string, SourceConflict>();
  for (const [sid, b] of backing) {
    if (b.clean > 0 || b.demoted.length === 0) continue;
    const marks = b.demoted.map(
      (e): EdgeConflictMark =>
        conflictMarkOf(e) ?? {
          kind: 'superseded',
          rule: 'valid-time:ended',
          counterpartIds: [],
          reason: `valid-time ended ${e.tvalidEnd}`,
          at: e.updatedAt,
        },
    );
    out.set(sid, {
      kinds: Array.from(new Set(marks.map((m) => m.kind))),
      rules: Array.from(new Set(marks.map((m) => m.rule))),
      edgeIds: b.demoted.map((e) => e.id),
      counterpartIds: Array.from(new Set(marks.flatMap((m) => m.counterpartIds))),
    });
  }
  return out;
}

/** A loser/winner memory pair derived from one superseded graph edge. */
export interface SourceConflictPair {
  /** Memory whose every backing edge was ended by the conflict. */
  loserId: string;
  /** Memory backing the edge that ended it. */
  winnerId: string;
  /** e.g. `graph:exclusive:works_at:ge_old->ge_new`. */
  reason: string;
}

/**
 * Memory-level contradictions implied by exclusive-relation supersedes: for
 * each memory the graph no longer backs (`conflictsBySource`), pair it with a
 * memory behind a winning edge. Only `superseded` marks yield pairs —
 * contested / opposed edges are disputes, not settled replacements.
 */
export function supersedePairsBySource(
  edges: Iterable<GraphEdge>,
  sourceIds: Iterable<string>,
  nowMs: number = Date.now(),
): SourceConflictPair[] {
  const all = Array.from(edges);
  const byId = new Map(all.map((e) => [e.id, e]));
  const flagged = conflictsBySource(all, sourceIds, nowMs);
  const out: SourceConflictPair[] = [];
  for (const [loserId] of flagged) {
    for (const e of all) {
      if (!e.isLatest || e.deleted || e.stale || !e.sourceIds.includes(loserId)) continue;
      const mark = conflictMarkOf(e);
      if (mark?.kind !== 'superseded') continue;
      const winnerEdge = mark.counterpartIds.map((id) => byId.get(id)).find((w) => w !== undefined);
      const winnerId = winnerEdge?.sourceIds.find((s) => s !== loserId && !flagged.has(s));
      if (!winnerEdge || !winnerId) continue;
      out.push({ loserId, winnerId, reason: `graph:${mark.rule}:${e.id}->${winnerEdge.id}` });
      break;
    }
  }
  return out;
}
