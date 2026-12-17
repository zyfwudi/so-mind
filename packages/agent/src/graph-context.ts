import {
  type GraphStore,
  type TemporalQueryResult,
  type TimeRange,
  differentialState,
  expandQuery,
  temporalQuery,
} from '@so-memory/mem';
import type { AssembleExtras } from './assemble-context.js';

/**
 * Step 9 graph orchestration (agent-side编排, kernel algorithms untouched). Two
 * "structure in place, orchestration missing" graph capabilities wired into the
 * recall / inject / maintain paths:
 *
 *   - bi-temporal routing: a query carrying time intent routes through
 *     `temporalQuery`, returning the relationship state AS OF that point rather
 *     than the latest, so historical context isn't polluted by current beliefs.
 *   - diff extras: build the high-value blobs `assembleContext` already has
 *     injection slots for (`AssembleExtras`).
 */

/**
 * Whether a query carries time intent — i.e. the rule expander resolved at
 * least one relative phrase ("last week", "last quarter") into an absolute
 * range. Reuses step 5's `expandQuery` so the two stay in lockstep: the same
 * phrase set that produces text variants also triggers temporal routing.
 */
export function extractTimeRanges(query: string, now?: number): TimeRange[] {
  return expandQuery(query, now !== undefined ? { now } : {}).timeRanges;
}

export interface TemporalRouteInput {
  /** Entity whose relationship history we want (e.g. an auth decision topic). */
  entityName: string;
  /** Query text — mined for time intent via the rule expander. */
  query: string;
  /** Clock override for relative-phrase resolution (tests). */
  now?: number;
  /** Also return superseded/stale edges alongside the as-of snapshot. */
  includeHistory?: boolean;
}

export interface TemporalRouteResult extends TemporalQueryResult {
  /** True when the query carried time intent and we routed as-of a past point. */
  routed: boolean;
  /** The time range that drove the routing, if any. */
  timeRange?: TimeRange;
}

/**
 * Route a query to the bi-temporal graph WHEN it carries time intent. If the
 * rule expander finds no time phrase, `routed` is false and we return the
 * entity's current edges (no historical pollution avoidance needed). When a
 * range is found we query `AS OF` its end — the latest state that was true
 * within the window — so "last quarter's decision on auth" surfaces that
 * quarter's belief, not today's.
 */
export async function temporalRoute(
  graph: GraphStore,
  input: TemporalRouteInput,
): Promise<TemporalRouteResult> {
  const ranges = extractTimeRanges(input.query, input.now);
  const range = ranges[0];
  // As-of the last instant of the window (exclusive end → step back 1ms).
  const asOf = range ? new Date(range.end - 1).toISOString() : undefined;
  const result = await temporalQuery(graph, {
    entityName: input.entityName,
    ...(asOf ? { asOf } : {}),
    ...(input.includeHistory ? { includeHistory: true } : {}),
  });
  return {
    ...result,
    routed: range !== undefined,
    ...(range ? { timeRange: range } : {}),
  };
}

/**
 * Build the differential-state narrative blob for `assembleContext`
 * (`AssembleExtras.diffNarrative`): "since you were last here, these project
 * facts changed". Returns undefined when the entity is unknown or nothing
 * changed in the window, so the caller simply omits the slot.
 */
export async function buildDiffNarrative(
  graph: GraphStore,
  input: { entityName: string; from?: string; to?: string; id?: string },
): Promise<AssembleExtras['diffNarrative']> {
  const diff = await differentialState(graph, {
    entityName: input.entityName,
    ...(input.from ? { from: input.from } : {}),
    ...(input.to ? { to: input.to } : {}),
  });
  if (!diff.entity || diff.totalChanges === 0) return undefined;
  const lines = diff.changes.map((c) => {
    const when = c.validFrom ? ` (${c.validFrom.slice(0, 10)})` : '';
    return `- ${c.edgeType} → ${c.targetName}${when}${c.isLatest ? '' : ' [superseded]'}`;
  });
  const content = `Since your last visit, ${diff.entity.name} changed:\n${lines.join('\n')}`;
  return { id: input.id ?? `diff:${diff.entity.name}`, content };
}
