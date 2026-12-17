import { randomBytes } from 'node:crypto';
import { sha256Fingerprint } from '@so-memory/mem';

/**
 * Metadata keys the layered (L0/L1/L2) redesign adds on top of the kernel's
 * own. All optional, so legacy stores read back unchanged. Agent-level
 * convention: the kernel never interprets them.
 */

/**
 * Sessions an L1 belief was distilled from (provenance). Replaces writing
 * `sessionId` on an L1, which conflated "where it came from" with "how narrowly
 * it is visible" and hid history from every new session under `scope:'session'`.
 */
export const ORIGIN_SESSION_IDS_METADATA_KEY = 'originSessionIds' as const;

/** Upper bound on `originSessionIds`; oldest entries fall off first. */
export const ORIGIN_SESSION_IDS_MAX = 20;

/** Append a session to an `originSessionIds` list: deduped, FIFO-capped. */
export function mergeOriginSessionIds(existing: unknown, sessionId: string): string[] {
  const prior = Array.isArray(existing)
    ? existing.filter((s): s is string => typeof s === 'string')
    : [];
  const next = prior.includes(sessionId) ? prior : [...prior, sessionId];
  return next.slice(-ORIGIN_SESSION_IDS_MAX);
}

/**
 * Workspaces an L1 belief was distilled from. Relevance signal for recall boosting, not an
 * access boundary: a belief updated from several projects lists all of them.
 */
export const ORIGIN_WORKSPACES_METADATA_KEY = 'originWorkspaces' as const;

/** Upper bound on `originWorkspaces`; oldest entries fall off first. */
export const ORIGIN_WORKSPACES_MAX = 10;

/** Append a workspace to an `originWorkspaces` list: deduped, FIFO-capped. */
export function mergeOriginWorkspaces(existing: unknown, workspace: string): string[] {
  const prior = Array.isArray(existing)
    ? existing.filter((s): s is string => typeof s === 'string')
    : [];
  const next = prior.includes(workspace) ? prior : [...prior, workspace];
  return next.slice(-ORIGIN_WORKSPACES_MAX);
}

// ---------------------------------------------------------------------------
// Belief (L1/L2) bookkeeping
// ---------------------------------------------------------------------------

export const FACET_KEY_METADATA_KEY = 'facetKey' as const;
export const HISTORY_METADATA_KEY = 'history' as const;
export const ARCHIVED_PROOF_COUNT_METADATA_KEY = 'archivedProofCount' as const;
export const EDITED_AT_METADATA_KEY = 'editedAt' as const;
export const TRUST_METADATA_KEY = 'trust' as const;
export const CONTENT_UPDATED_AT_METADATA_KEY = 'contentUpdatedAt' as const;
/** Newest source `contentUpdatedAt` the persona was built from; only ever grows. */
export const LAST_SOURCE_SEEN_AT_METADATA_KEY = 'lastSourceSeenAt' as const;
/** `true` when a persona is known to be out of date but could not be rebuilt. */
export const STALE_METADATA_KEY = 'stale' as const;
/** Whose profile a persona is: `user` follows the person, `agent` this instance. */
export const PERSONA_SCOPE_METADATA_KEY = 'personaScope' as const;
export type PersonaScope = 'user' | 'agent';

export const HISTORY_MAX = 5;
/** Cap on `sourceIds`; beyond it the middle is folded into `archivedProofCount`. */
export const SOURCE_IDS_MAX = 200;
const SOURCE_KEEP_OLDEST = 64;

export interface HistoryEntry {
  content: string;
  at: string;
  /** The overwritten text was a human edit — never evicted while it is the newest one. */
  edited?: boolean;
}

/** Random, content-independent id for a derived memory. Never changes once written. */
export function newBeliefId(): string {
  return `mem_${randomBytes(8).toString('hex')}`;
}

/** Normalise for facet comparison: case, whitespace and trailing punctuation don't matter. */
export function normalizeFacetText(content: string): string {
  return content
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\s.。!！?？;；,，]+$/u, '')
    .trim();
}

/** Facet key when no LLM names one: hash of the normalised content. */
export function contentFacetKey(content: string): string {
  return sha256Fingerprint(normalizeFacetText(content), '');
}

export function readFacetKey(meta: Record<string, unknown> | undefined, content: string): string {
  const v = meta?.[FACET_KEY_METADATA_KEY];
  return typeof v === 'string' && v ? v : contentFacetKey(content);
}

/** Evidence count = live pointers + the ones folded away by the cap. */
export function proofCountOf(meta: Record<string, unknown> | undefined): number {
  const ids = meta?.sourceIds;
  const archived = meta?.[ARCHIVED_PROOF_COUNT_METADATA_KEY];
  return (Array.isArray(ids) ? ids.length : 0) + (typeof archived === 'number' ? archived : 0);
}

/**
 * Union `added` into `existing`. Over the cap, sort by source time (oldest
 * first — the earliest evidence is usually what the belief rests on) and keep
 * the oldest 64 plus the newest remainder; the folded middle is counted, not
 * dropped silently. `timeOf` is only consulted when the cap is exceeded.
 */
export function mergeSourceIds(
  existing: readonly string[],
  added: readonly string[],
  timeOf?: (id: string) => number,
): { sourceIds: string[]; archived: number } {
  const union = [...new Set([...existing, ...added])];
  if (union.length <= SOURCE_IDS_MAX) return { sourceIds: union, archived: 0 };
  const t = timeOf ?? ((): number => 0);
  const sorted = union
    .map((id, i) => ({ id, i, at: t(id) }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.id);
  const keepNewest = SOURCE_IDS_MAX - SOURCE_KEEP_OLDEST;
  const kept = [...sorted.slice(0, SOURCE_KEEP_OLDEST), ...sorted.slice(sorted.length - keepNewest)];
  return { sourceIds: kept, archived: sorted.length - kept.length };
}

/** Append to `history`, capped; the newest human-edited entry survives eviction. */
export function pushHistory(history: unknown, entry: HistoryEntry): HistoryEntry[] {
  const prior = Array.isArray(history)
    ? (history.filter(
        (h): h is HistoryEntry =>
          !!h && typeof h === 'object' && typeof (h as HistoryEntry).content === 'string',
      ) as HistoryEntry[])
    : [];
  const next = [...prior, entry];
  while (next.length > HISTORY_MAX) {
    let lastEdited = -1;
    for (let i = next.length - 1; i >= 0; i--) {
      if (next[i]?.edited) {
        lastEdited = i;
        break;
      }
    }
    // Evict the oldest entry that is not the protected edit.
    const evict = next.findIndex((_, i) => i !== lastEdited);
    next.splice(evict, 1);
  }
  return next;
}
