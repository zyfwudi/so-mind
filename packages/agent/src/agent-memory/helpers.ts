import { sessionGist } from '../structured-fact.js';
import {
  AGENT_ID_METADATA_KEY,
  KIND_METADATA_KEY,
  ORIGIN_METADATA_KEY,
  ORIGIN_EXTERNAL,
  DRAFT_METADATA_KEY,
  SESSION_RECORD_PREFIX,
  SESSION_SUMMARY_ID_SUFFIX,
} from './types.js';
import type { DocumentInterface, MemoryTrack } from '@so-memory/mem';
import type { UnifiedMemory } from '../unified.js';
import { SUMMARY_METADATA_KEY, renderReference } from '../assemble-context.js';
import { TITLE_METADATA_KEY } from '../knowledge/index.js';

export function readAgentId(meta: Record<string, unknown> | undefined): string | undefined {
  const v = meta?.[AGENT_ID_METADATA_KEY];
  return typeof v === 'string' ? v : undefined;
}

/** Read the `kind` discriminator (`session-raw` for the short-term buffer). */
/**
 * Memories the automatic forget policy must never touch: authoritative
 * external content (the knowledge track, user-supplied profiles). Decay would
 * delete them for lack of access, which is the wrong signal for a source of
 * truth. Only an explicit `forget` (panel, CLI) removes them.
 */
export function isForgetExempt(u: { track: MemoryTrack; metadata: unknown }): boolean {
  const meta = u.metadata as Record<string, unknown> | undefined;
  return u.track === 'knowledge' || meta?.[ORIGIN_METADATA_KEY] === ORIGIN_EXTERNAL;
}

/** A recap's id is its session record's id plus a fixed suffix, so a ledger row can be told apart without a kind. */
export function isSummaryId(id: string): boolean {
  return id.endsWith(SESSION_SUMMARY_ID_SUFFIX) && id.startsWith(SESSION_RECORD_PREFIX);
}

export function readKind(meta: Record<string, unknown> | undefined): string | undefined {
  const v = meta?.[KIND_METADATA_KEY];
  return typeof v === 'string' ? v : undefined;
}

/**
 * Track post-filter shared by `recall` / `recallUnified`. Runs on the projected
 * `UnifiedMemory` (which carries both `.track` and `.layer`).
 *
 *   - `tracks`      : keep only these tracks (undefined = keep all).
 *   - `sourceTypes` : keep only these `metadata.sourceType` values.
 *
 * Layer filtering used to live here as a per-track map. It is gone from the
 * default path: searching every layer and letting a distilled memory suppress
 * its own direct evidence (`preferDerived`) removes redundancy without making
 * undigested memories unreachable. `layers` is still honoured as a debug switch
 * and is applied by the kernel's `LayeredMemory`, which constrains `episodic`
 * only — `knowledge` is never layer-filtered.
 */
export function passesTrackFilter<M extends Record<string, unknown>>(
  u: UnifiedMemory<M>,
  opts: {
    tracks?: MemoryTrack[];
    sourceTypes?: string[];
  },
): boolean {
  // A draft note is the author's own scratch space: never part of what an agent recalls.
  if ((u.metadata as Record<string, unknown> | undefined)?.[DRAFT_METADATA_KEY] === true) return false;
  if (opts.tracks && !opts.tracks.includes(u.track)) return false;
  if (opts.sourceTypes) {
    const st = (u.metadata as Record<string, unknown>)?.sourceType;
    if (typeof st !== 'string' || !opts.sourceTypes.includes(st)) return false;
  }
  return true;
}

/**
 * Append an id to a sourceIds array without duplicating it.
 */
export function mergeSourceIds(existing: string[] | undefined, id: string): string[] {
  const set = new Set(existing ?? []);
  set.add(id);
  return Array.from(set);
}

/** Extract a human message from an unknown thrown value (for warn logs). */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Deterministic index form for a knowledge-directory entry (P3): `[ref:id]
 * title — summary`, drawing on the `title` / `summary` metadata the knowledge
 * ingest stored (zero-LLM). Falls back to the generic {@link renderReference}
 * when neither is present, so an entry is never rendered as its full body at
 * cold start. Reversible via the `[ref:id]` prefix / `<<expand:id>>`.
 */
export function renderKnowledgeEntry(u: UnifiedMemory<Record<string, unknown>>): string {
  const title = u.metadata?.[TITLE_METADATA_KEY];
  const summary = u.metadata?.[SUMMARY_METADATA_KEY];
  const t = typeof title === 'string' && title ? title : undefined;
  const s = typeof summary === 'string' && summary ? summary : undefined;
  if (!t && !s) return renderReference(u);
  const body = t && s ? `${t} — ${s}` : (t ?? s ?? '');
  return `[ref:${u.id}] ${body}`;
}

/**
 * Zero-LLM distillation fallback (§决策2). Joins each source doc's first
 * sentence into one blob and points `sourceIds` back at every original, so
 * drill-down still recovers the full evidence. Mirrors the deterministic,
 * no-LLM style of `assemble-context.ts#renderReference`. Coarser than an LLM
 * summary, but never fabricates and never throws.
 */
export function deterministicDistill<M extends Record<string, unknown>>(
  docs: DocumentInterface<M>[],
): { content: string; sourceIds: string[] } {
  const firstSentence = (text: string): string => {
    const s = text.trim().split(/(?<=[.。!?！？])\s/)[0] ?? text.trim();
    return s.length > 160 ? `${s.slice(0, 157)}…` : s;
  };
  // Older beliefs can still hold raw capture markup (`[user] …`, `[Bash] input: …`). Show
  // what was asked, not the markup.
  const line = (text: string): string => (/^\[(user|assistant|tool|system)\] /m.test(text.trim()) ? sessionGist(text) : firstSentence(text));
  const content = docs.map((d) => `- ${line(d.pageContent) || firstSentence(d.pageContent)}`).join('\n');
  const sourceIds = docs.map((d) => d.id ?? '').filter(Boolean);
  return { content, sourceIds };
}
