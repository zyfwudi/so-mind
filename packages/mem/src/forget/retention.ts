import { recordAudit } from '../shared';
import type { Store } from '../shared';
import {
  type RetentionTier,
  type RetentionWeights,
  type ScoredMemory,
  type TierBreakdown,
  type TierThresholds,
  scoreAll,
} from './score';
import type { ForgetStore } from './store';
import type { ForgettableMemory } from './types';

// Persisted retention row. Satisfies `Deletable` (via `id`) so it can live
// in the same InMemoryStore / SqliteStore machinery as memories, keeping
// the kernel's zero-extra-dependency contract. `id` mirrors the scored
// memory id so lookups are a direct `get(memoryId)`.
export interface RetentionScoreRow {
  id: string;
  score: number;
  tier: RetentionTier;
  scoredAt: string;
  // Deletable shape — retention rows are never soft-deleted, but the store
  // contract requires the fields to exist.
  deleted?: boolean;
  deletedAt?: string;
}

export type RetentionStore = Store<RetentionScoreRow>;

export interface PersistRetentionOptions {
  weights?: RetentionWeights;
  thresholds?: TierThresholds;
  now?: number;
  actor?: string;
}

export interface PersistRetentionResult {
  total: number;
  breakdown: TierBreakdown;
  scored: ScoredMemory[];
}

// Score every live memory and flush the results to a dedicated retention
// store in one batched write. Recomputing retention on every
// read is wasteful; persisting lets eviction and dashboards query tiers without
// re-scanning the whole corpus. One batched audit row per sweep — never
// per-memory, which would flood the audit log on large stores.
export async function persistRetention<T extends ForgettableMemory>(
  memStore: ForgetStore<T>,
  retentionStore: RetentionStore,
  opts: PersistRetentionOptions = {},
): Promise<PersistRetentionResult> {
  const now = opts.now ?? Date.now();
  const items = await memStore.list();
  const { scored, breakdown } = scoreAll(items, {
    weights: opts.weights,
    thresholds: opts.thresholds,
    now,
  });

  const scoredAt = new Date(now).toISOString();
  const rows: Array<[string, RetentionScoreRow]> = scored.map((s) => [
    s.id,
    { id: s.id, score: s.score, tier: s.tier, scoredAt },
  ]);
  if (rows.length > 0) {
    await retentionStore.setMany(rows);
    await recordAudit('retention_score', 'global', opts.actor ?? 'system', {
      total: scored.length,
      breakdown,
    });
  }

  return { total: scored.length, breakdown, scored };
}

// Read back the persisted tier for a memory. Returns null when the memory
// has not been scored yet (no sweep has run since it was written).
export async function getRetention(
  retentionStore: RetentionStore,
  memoryId: string,
): Promise<RetentionScoreRow | null> {
  return retentionStore.get(memoryId);
}
