import type { RecalledMemory } from '../memory.js';
import { type MemoryLayer, readLayer, readSourceIds } from '../layers.js';

/**
 * Let a distilled belief stand in for the raw evidence it was derived from.
 *
 * If a hit in the window is an L1 (by default), the L0 hits its `sourceIds`
 * point at are redundant — the belief already says it, and the raw is one
 * `expandReference` away. Dropping them frees budget for other candidates and
 * keeps injected tokens down. One hop only; mirrors Hindsight's
 * `prefer_observations`.
 *
 * Pure: no IO, no ordering change among survivors. Run it AFTER the caller's
 * access-control and `excludeRaw` filtering. Done earlier, it could delete a
 * visible raw hit on account of a derived hit the caller is then not allowed to
 * see, leaving nothing.
 */

export interface PreferDerivedOptions {
  /** Default `true`. `false` returns the input untouched (the rollback switch). */
  enabled?: boolean;
  /**
   * How many leading hits can act as suppressors. Default `k * 2`; when `k` is
   * not known, the whole list.
   */
  windowSize?: number;
  /** Layers whose hits may suppress their sources. Default `['L1']`. */
  suppressorLayers?: MemoryLayer[];
  /** Target result size; only used to derive the default window and to backfill. */
  k?: number;
}

export interface PreferDerivedResult<M extends Record<string, unknown>> {
  hits: RecalledMemory<M>[];
  /** Which hit was removed and which derived hit replaced it (for explain / benchmarks). */
  suppressed: Array<{ id: string; byId: string }>;
}

const SESSION_RAW = 'session-raw';

export function preferDerived<M extends Record<string, unknown>>(
  hits: RecalledMemory<M>[],
  opts: PreferDerivedOptions = {},
): PreferDerivedResult<M> {
  if (opts.enabled === false || hits.length === 0) return { hits, suppressed: [] };

  const suppressors = new Set<MemoryLayer>(opts.suppressorLayers ?? ['L1']);
  const window = Math.min(
    hits.length,
    Math.max(1, Math.floor(opts.windowSize ?? (opts.k !== undefined ? opts.k * 2 : hits.length))),
  );

  // source id -> the derived hit that covers it (first one in rank order wins).
  const coveredBy = new Map<string, string>();
  for (let i = 0; i < window; i++) {
    const h = hits[i] as RecalledMemory<M>;
    const meta = h.doc.metadata as Record<string, unknown>;
    if (!suppressors.has(readLayer(meta))) continue;
    for (const src of readSourceIds(meta)) if (!coveredBy.has(src)) coveredBy.set(src, h.id);
  }
  if (coveredBy.size === 0) return { hits, suppressed: [] };

  const suppressed: Array<{ id: string; byId: string }> = [];
  const survivors: RecalledMemory<M>[] = [];
  for (const h of hits) {
    const meta = h.doc.metadata as Record<string, unknown>;
    const by = coveredBy.get(h.id);
    // Only raw evidence is replaceable. A live session buffer is exempt: the
    // injector re-surfaces it on purpose, and it has no belief yet to stand in.
    if (by !== undefined && by !== h.id && readLayer(meta) === 'L0' && meta.kind !== SESSION_RAW) {
      suppressed.push({ id: h.id, byId: by });
      continue;
    }
    survivors.push(h);
  }
  return { hits: survivors, suppressed };
}
