import { recordAudit } from '../shared';
import type { ForgetStore } from './store';
import type { DeletionReason, ForgettableMemory } from './types';

export interface EvictResult {
  count: number;
  reason: DeletionReason;
  durationMs: number;
}

export interface CapacityEvictOptions {
  maxItems: number;
  project?: string;
}

export interface StaleSessionOptions {
  staleDays?: number;
  onStale?: (items: ForgettableMemory[]) => void | Promise<void>;
}

export interface StaleSessionResult {
  staleCount: number;
  evicted: number;
}

// Soft delete writes a tombstone. Flat KV memory stores hard-delete immediately,
// which means a mistaken contradiction merge or interference suppression
// can't be reviewed or reversed. The tombstone gives downstream indexes
// time to invalidate and the operator a window to recover.
export async function softDelete<T extends ForgettableMemory>(
  store: ForgetStore<T>,
  items: T[],
  reason: DeletionReason,
  batchSize = 100,
): Promise<EvictResult> {
  const start = Date.now();
  const now = new Date().toISOString();
  for (let i = 0; i < items.length; i += batchSize) {
    const batch: Array<[string, T]> = items.slice(i, i + batchSize).map((it) => [
      it.id,
      { ...it, deleted: true, deletedAt: now, deletedReason: reason },
    ]);
    await store.setMany(batch);
  }
  return { count: items.length, reason, durationMs: Date.now() - start };
}

export async function hardDelete<T extends ForgettableMemory>(
  store: ForgetStore<T>,
  ids: string[],
  batchSize = 200,
  reason: DeletionReason = 'manual',
): Promise<EvictResult> {
  const start = Date.now();
  for (let i = 0; i < ids.length; i += batchSize) {
    await store.deleteMany(ids.slice(i, i + batchSize));
  }
  return { count: ids.length, reason, durationMs: Date.now() - start };
}

export async function gcTombstones<T extends ForgettableMemory>(
  store: ForgetStore<T>,
  graceMs: number,
  now = Date.now(),
): Promise<EvictResult> {
  const all = await store.list();
  const expired = all.filter(
    (m) =>
      m.deleted &&
      m.deletedAt &&
      now - new Date(m.deletedAt).getTime() >= graceMs,
  );
  return hardDelete(
    store,
    expired.map((m) => m.id),
  );
}

export async function capacityEvict<T extends ForgettableMemory>(
  store: ForgetStore<T>,
  opts: CapacityEvictOptions,
  now = Date.now(),
): Promise<EvictResult> {
  const all = await store.list();
  const live = all.filter((m) => {
    if (m.deleted || m.pinned) return false;
    if (opts.project && (m as T & { project?: string }).project !== opts.project) return false;
    return true;
  });

  if (live.length <= opts.maxItems) {
    return { count: 0, reason: 'low-strength', durationMs: 0 };
  }

  live.sort((a, b) => a.importance - b.importance || a.strength - b.strength);
  const excess = live.slice(0, live.length - opts.maxItems);

  recordAudit('capacity_evict', opts.project ?? 'global', 'system', {
    total: live.length,
    maxItems: opts.maxItems,
    evicting: excess.length,
  });

  return softDelete(store, excess, 'low-strength');
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export async function evictStaleSessions<T extends ForgettableMemory>(
  store: ForgetStore<T>,
  opts: StaleSessionOptions = {},
  now = Date.now(),
): Promise<StaleSessionResult> {
  const staleDays = opts.staleDays ?? 30;
  const threshold = now - staleDays * MS_PER_DAY;

  const all = await store.list();
  const stale = all.filter(
    (m) =>
      !m.deleted &&
      !m.pinned &&
      new Date(m.updatedAt).getTime() < threshold &&
      m.accessCount === 0 &&
      m.strength < 0.3,
  );

  if (stale.length === 0) {
    return { staleCount: 0, evicted: 0 };
  }

  if (opts.onStale) {
    await opts.onStale(stale);
  }

  recordAudit('stale_session_evict', 'global', 'system', {
    staleDays,
    staleCount: stale.length,
  });

  const result = await softDelete(store, stale, 'low-strength');
  return { staleCount: stale.length, evicted: result.count };
}

