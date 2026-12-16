import { cosineSim } from './contradiction';
import type { ForgettableMemory } from './types';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface InterferenceOptions {
  similarityThreshold?: number;
  suppressFactor?: number;
  minAgeDiffDays?: number;
  mode?: 'mark' | 'suppress' | 'both';
}

export interface InterferenceEvent<T extends ForgettableMemory> {
  newer: T;
  older: T;
  similarity: number;
  oldStrength: number;
  newStrength: number;
}

// Retroactive interference: a newer memory similar to an older one
// suppresses the older's strength and marks it superseded. This is the
// missing piece in TTL-only memory stores — once a memory is corrected, the old
// version keeps polluting search until it happens to TTL out. With
// interference the corrected memory wins immediately and the old one
// fades within a sweep cycle.
export function applyInterference<T extends ForgettableMemory>(
  items: T[],
  opts: InterferenceOptions = {},
): Array<InterferenceEvent<T>> {
  const threshold = opts.similarityThreshold ?? 0.88;
  const suppress = opts.suppressFactor ?? 0.4;
  const minAge = opts.minAgeDiffDays ?? 0;
  const mode = opts.mode ?? 'both';

  const eligible: Array<{ item: T; embedding: number[] }> = [];
  for (const m of items) {
    if (!m.deleted && m.embedding && m.embedding.length > 0) {
      eligible.push({ item: m, embedding: m.embedding });
    }
  }
  eligible.sort(
    (a, b) =>
      new Date(a.item.createdAt).getTime() -
      new Date(b.item.createdAt).getTime(),
  );

  const events: Array<InterferenceEvent<T>> = [];

  for (let n = eligible.length - 1; n >= 0; n--) {
    const newer = eligible[n];
    for (let o = 0; o < n; o++) {
      const older = eligible[o];
      if (older.item.supersededBy) continue;
      const ageDiff =
        (new Date(newer.item.createdAt).getTime() -
          new Date(older.item.createdAt).getTime()) /
        MS_PER_DAY;
      if (ageDiff < minAge) continue;
      const sim = cosineSim(newer.embedding, older.embedding);
      if (sim < threshold) continue;

      const oldStrength = older.item.strength;
      let newStrength = oldStrength;
      if (mode === 'suppress' || mode === 'both') {
        newStrength = Math.max(0.05, oldStrength * suppress);
        older.item.strength = newStrength;
      }
      if (mode === 'mark' || mode === 'both') {
        older.item.supersededBy = newer.item.id;
        newer.item.supersedes = [
          ...(newer.item.supersedes ?? []),
          older.item.id,
        ];
      }
      events.push({
        newer: newer.item,
        older: older.item,
        similarity: sim,
        oldStrength,
        newStrength,
      });
    }
  }
  return events;
}
