/**
 * Memory track — reserved metadata contract (orthogonal to `layer`).
 *
 * Where `layer` (see `layers.ts`) answers a *vertical* question — how far a
 * memory is from raw evidence, how many times it has been distilled — `track`
 * answers an orthogonal *horizontal* one: what kind of memory it is by origin.
 *
 *   - `episodic`  — memory that came from a conversation and its distillation
 *                   pyramid (L0 turn → L1 episode → L2 persona). The default.
 *   - `knowledge` — externally injected knowledge (long documents, team wikis,
 *                   local markdown). It is an authoritative source in its own
 *                   right: no lower conversation evidence sits beneath it, so
 *                   the L0/L1/L2 distillation axis does not apply to it.
 *
 * The two axes are independent: a memory has both a `track` and a `layer`.
 * Recall filters them separately. There is no default layer filter any more
 * (see `layers.ts`); an explicit `layers` option is a debug switch and only ever
 * constrains `episodic`, so `knowledge` is never judged by it (otherwise it would
 * be dropped as if it were raw L0).
 *
 * Like `layer`, this is a *reserved metadata key*, not an enforced schema: the
 * kernel only assigns it meaning and never mutates existing corpora. Absent =
 * treated as `episodic`, so old memories keep working unchanged. All track
 * *policy* (write-side tagging, recall-time filtering) lives in the agent
 * facade — the kernel just defines the contract.
 */

export type MemoryTrack = 'episodic' | 'knowledge';

export const MEMORY_TRACK_METADATA_KEY = 'track' as const;

export function readTrack(metadata: Record<string, unknown> | undefined): MemoryTrack {
  return metadata?.[MEMORY_TRACK_METADATA_KEY] === 'knowledge' ? 'knowledge' : 'episodic';
}
