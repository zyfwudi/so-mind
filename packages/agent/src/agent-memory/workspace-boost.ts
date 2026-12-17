import { ORIGIN_WORKSPACES_METADATA_KEY } from '../layered-meta.js';

/** Score multiplier for a belief that came from the caller's current workspace. */
export const DEFAULT_WORKSPACE_BOOST = 1.25;

/** Whether a memory's metadata lists `workspace` among the projects it was distilled from. */
export function fromWorkspace(
  meta: Record<string, unknown> | undefined,
  workspace: string,
): boolean {
  const origin = meta?.[ORIGIN_WORKSPACES_METADATA_KEY];
  return Array.isArray(origin) && origin.includes(workspace);
}

/**
 * Favour the current workspace's beliefs without hiding anyone else's: matching hits have
 * their score multiplied and the list is re-sorted by score. Hits from other workspaces, and
 * ones with no workspace at all (older data), keep their score, so nothing is filtered or
 * demoted. With no `workspace`, or when nothing matches, the input comes back untouched, so
 * ranking is identical to a recall that never heard of workspaces.
 *
 * Runs after scope isolation and before the final cut to k, so the boost can lift a hit
 * from the over-fetched tail into the window but never exposes one the caller cannot read.
 */
export function boostWorkspace<T>(
  items: readonly T[],
  opts: { workspace?: string | undefined; factor?: number | undefined },
  access: {
    meta: (item: T) => Record<string, unknown> | undefined;
    score: (item: T) => number;
    withScore: (item: T, score: number, factor: number) => T;
  },
): T[] {
  const factor = opts.factor ?? DEFAULT_WORKSPACE_BOOST;
  if (!opts.workspace || !Number.isFinite(factor) || factor <= 1) return [...items];
  const workspace = opts.workspace;

  let boosted = 0;
  const scored = items.map((item, index) => {
    const hit = fromWorkspace(access.meta(item), workspace);
    if (hit) boosted++;
    const base = access.score(item);
    return {
      item: hit ? access.withScore(item, base * factor, factor) : item,
      index,
      rank: hit ? base * factor : base,
    };
  });
  if (boosted === 0) return [...items];

  // Ties keep recall order, so the sort never reshuffles hits the boost did not touch.
  return scored.sort((a, b) => b.rank - a.rank || a.index - b.index).map((s) => s.item);
}
