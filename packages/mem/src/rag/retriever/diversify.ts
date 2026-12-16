/**
 * Session diversification — a pure, stable-order post-filter that caps how many
 * hits come from a single source (session), so one chatty session can't flood
 * the result set. Runs in the recall pipeline after scope isolation and before
 * drill-down (§4.3).
 *
 * Kept structurally minimal: it only needs each hit's `metadata`, so it works
 * on any `{ doc: { metadata } }` shape (kernel `RecalledMemory`, agent
 * `AgentRecalledMemory`, …) without importing either.
 */

export interface DiversifyOptions {
  /** Max hits kept per source (session). Must be ≥ 1. */
  perSourceMax: number;
  /**
   * Metadata key identifying the source to group by. Default `sessionId`.
   * Hits missing the key are each treated as their own unique source (never
   * capped against each other).
   */
  sourceKey?: string;
  /**
   * Final cap on the returned list. When set, after per-source capping the
   * result is backfilled from the capped-out remainder (preserving order) up to
   * this many items — so diversification never shrinks the set below what a
   * caller's `k` expects if enough candidates exist.
   */
  k?: number;
}

interface HasMetadata {
  doc: { metadata: Record<string, unknown> };
}

function sourceOf(item: HasMetadata, key: string, index: number): string {
  const v = item.doc.metadata?.[key];
  // Missing source → unique per-item bucket so these are never capped together.
  return typeof v === 'string' && v.length > 0 ? `s:${v}` : `u:${index}`;
}

/**
 * Cap `hits` to `perSourceMax` per source, preserving the input's relative
 * order. When `k` is given, backfill from the capped-out remainder (still in
 * order) to reach up to `k` items.
 */
export function diversifyBySource<T extends HasMetadata>(
  hits: T[],
  opts: DiversifyOptions,
): T[] {
  const perSourceMax = Math.max(1, Math.floor(opts.perSourceMax));
  const sourceKey = opts.sourceKey ?? 'sessionId';

  const counts = new Map<string, number>();
  const kept: T[] = [];
  const overflow: T[] = [];

  hits.forEach((hit, i) => {
    const src = sourceOf(hit, sourceKey, i);
    const n = counts.get(src) ?? 0;
    if (n < perSourceMax) {
      counts.set(src, n + 1);
      kept.push(hit);
    } else {
      overflow.push(hit);
    }
  });

  if (opts.k === undefined) return kept;

  const target = Math.max(0, Math.floor(opts.k));
  if (kept.length >= target) return kept.slice(0, target);
  // Backfill from overflow (already in original order) to reach k.
  return [...kept, ...overflow.slice(0, target - kept.length)];
}
