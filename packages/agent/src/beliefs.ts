import { CHAT_TASK_MAX_TOKENS } from './chat/settings.js';
import { untrusted } from './distill/prompt.js';
import { BELIEF_SYSTEM } from './distill/prompts.js';
import type { ChatModel } from './chat/types.js';
import { contentFacetKey, normalizeFacetText } from './layered-meta.js';
import type { StructuredFact } from './structured-fact.js';

/**
 * Belief merge (L1): decide, for each newly extracted fact, whether it creates
 * a new belief or updates one we already hold. Pure logic only; the IO (recall
 * of candidates, writes, audit) lives in AgentMemory.
 */

export type BeliefTrust = 'trusted' | 'untrusted';

/** What the decider is allowed to see of an existing belief. */
export interface BeliefCandidate {
  id: string;
  facetKey: string;
  firstLine: string;
  proofCount: number;
  trust: BeliefTrust;
  /** `contentFacetKey` of the WHOLE stored text (firstLine is truncated), to spot exact repeats. */
  contentKey?: string;
}

export type BeliefAction =
  | { action: 'create'; facetKey: string; content: string; sourceIds: string[] }
  | { action: 'update'; targetId: string; facetKey: string; content: string; sourceIds: string[] }
  | { action: 'delete'; targetId: string; reason: string };

/**
 * LLM seam. Receives the new facts and a bounded candidate set; returns actions.
 * Whatever it returns is untrusted: `validateActions` gates every action.
 */
export type BeliefExtractor = (
  newFacts: StructuredFact[],
  candidates: BeliefCandidate[],
) => Promise<BeliefAction[]>;

export type RejectRule =
  | 'belief_target_rejected'
  | 'belief_facet_mismatch'
  | 'belief_create_quota'
  | 'belief_trust_downgrade';

export interface ValidationContext {
  candidates: ReadonlyMap<string, BeliefCandidate>;
  /** Number of new facts this round; caps how many beliefs may be created. */
  factCount: number;
  /** Source ids the model may legitimately cite (those of the new facts). */
  allowedSourceIds: ReadonlySet<string>;
  /** Trust of an action, derived from the evidence it cites. Absent → all trusted. */
  trustOf?: (sourceIds: readonly string[]) => BeliefTrust;
}

export interface Rejected {
  action: BeliefAction;
  rule: RejectRule;
}

/**
 * Gate model output before anything is written:
 *  1. `targetId` must be one of the candidates shown (the model may only touch
 *     what it saw this round);
 *  2. an update must keep the target's `facetKey` — re-keying is a create;
 *  3. at most `factCount` creates;
 *  4. cited sources are restricted to this round's evidence;
 *  5. evidence from untrusted input (tool output, imported docs) cannot rewrite
 *     a trusted belief — it may only add itself as a source.
 */
export function validateActions(
  actions: readonly BeliefAction[],
  ctx: ValidationContext,
): { accepted: BeliefAction[]; rejected: Rejected[] } {
  const accepted: BeliefAction[] = [];
  const rejected: Rejected[] = [];
  let creates = 0;
  const fallbackSources = [...ctx.allowedSourceIds];

  const cite = (ids: readonly string[]): string[] => {
    const kept = ids.filter((s) => ctx.allowedSourceIds.has(s));
    return kept.length > 0 ? kept : fallbackSources;
  };

  for (const a of actions) {
    if (a.action === 'create') {
      if (creates >= ctx.factCount) {
        rejected.push({ action: a, rule: 'belief_create_quota' });
        continue;
      }
      creates++;
      accepted.push({ ...a, sourceIds: cite(a.sourceIds) });
      continue;
    }
    const target = ctx.candidates.get(a.targetId);
    if (!target) {
      rejected.push({ action: a, rule: 'belief_target_rejected' });
      continue;
    }
    if (a.action === 'update') {
      if (a.facetKey !== target.facetKey) {
        rejected.push({ action: a, rule: 'belief_facet_mismatch' });
        continue;
      }
      const sourceIds = cite(a.sourceIds);
      if (
        target.trust === 'trusted' &&
        ctx.trustOf?.(sourceIds) === 'untrusted' &&
        !sameClaim(target.firstLine, a.content)
      ) {
        rejected.push({ action: a, rule: 'belief_trust_downgrade' });
        continue;
      }
      accepted.push({ ...a, sourceIds });
      continue;
    }
    accepted.push(a);
  }
  return { accepted, rejected };
}

/**
 * Zero-LLM decision: facts with the same normalised content collapse into one;
 * a candidate holding that facet is updated (sources merged), otherwise a new
 * belief is created. Paraphrases are NOT merged here — that needs the model.
 */
export function planDeterministic(
  facts: readonly StructuredFact[],
  candidates: readonly BeliefCandidate[],
): BeliefAction[] {
  const byFacet = new Map<string, { content: string; sourceIds: Set<string> }>();
  for (const f of facts) {
    const key = contentFacetKey(f.content);
    const slot = byFacet.get(key) ?? { content: f.content, sourceIds: new Set<string>() };
    for (const s of f.sourceIds) slot.sourceIds.add(s);
    byFacet.set(key, slot);
  }
  const holder = new Map<string, BeliefCandidate>();
  for (const c of candidates) if (!holder.has(c.facetKey)) holder.set(c.facetKey, c);

  const out: BeliefAction[] = [];
  for (const [facetKey, slot] of byFacet) {
    const sourceIds = [...slot.sourceIds];
    const hit = holder.get(facetKey);
    out.push(
      hit
        ? { action: 'update', targetId: hit.id, facetKey, content: slot.content, sourceIds }
        : { action: 'create', facetKey, content: slot.content, sourceIds },
    );
  }
  return out;
}

/**
 * Pull out facts that restate an existing belief verbatim (modulo case / spacing /
 * punctuation) and fold each into that belief as an update, so the model never sees
 * them. Only the full stored text counts, never `firstLine`, so a multi-line belief
 * is not overwritten by its own first line.
 */
export function splitExactDuplicates(
  facts: readonly StructuredFact[],
  candidates: readonly BeliefCandidate[],
): { actions: BeliefAction[]; rest: StructuredFact[] } {
  const holder = new Map<string, BeliefCandidate>();
  for (const c of candidates) if (c.contentKey && !holder.has(c.contentKey)) holder.set(c.contentKey, c);
  const slots = new Map<string, { cand: BeliefCandidate; content: string; sourceIds: Set<string> }>();
  const rest: StructuredFact[] = [];
  for (const f of facts) {
    const cand = holder.get(contentFacetKey(f.content));
    if (!cand) {
      rest.push(f);
      continue;
    }
    const slot = slots.get(cand.id) ?? { cand, content: f.content, sourceIds: new Set<string>() };
    for (const s of f.sourceIds) slot.sourceIds.add(s);
    slots.set(cand.id, slot);
  }
  const actions = [...slots.values()].map(
    (s): BeliefAction => ({
      action: 'update',
      targetId: s.cand.id,
      facetKey: s.cand.facetKey,
      content: s.content,
      sourceIds: [...s.sourceIds],
    }),
  );
  return { actions, rest };
}

/**
 * Short aliases (`B0`, `B1`, ...) for the candidates shown to the model. A real id is
 * 20 characters of hex the model can mistype or invent; an alias is a few tokens and
 * is resolved back before validation, which still checks the real id.
 */
export function candidateAliases(candidates: readonly BeliefCandidate[]): Map<string, string> {
  return new Map(candidates.map((c, i) => [`B${i}`, c.id]));
}

/** Rewrite `targetId` aliases in raw model output to real ids. Unknown values pass through. */
export function resolveTargetAliases(raw: unknown, aliases: ReadonlyMap<string, string>): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((el) => {
    if (!el || typeof el !== 'object') return el;
    const o = el as Record<string, unknown>;
    if (typeof o.targetId !== 'string') return el;
    const real = aliases.get(o.targetId.trim().toUpperCase());
    return real ? { ...o, targetId: real } : el;
  });
}

/** True when `next` is the same claim as `prev` modulo case / spacing / trailing punctuation. */
export function sameClaim(prev: string, next: string): boolean {
  return normalizeFacetText(prev) === normalizeFacetText(next);
}

const MAX_FACET_KEY = 80;
const MAX_CONTENT = 600;

/** Strict schema parse of model output. Unknown fields are dropped, bad rows skipped. */
export function parseBeliefActions(raw: unknown): BeliefAction[] {
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown, max: number): string =>
    typeof v === 'string' ? v.trim().slice(0, max) : '';
  const ids = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
  const out: BeliefAction[] = [];
  for (const el of raw) {
    if (!el || typeof el !== 'object') continue;
    const o = el as Record<string, unknown>;
    if (o.action === 'create') {
      const content = str(o.content, MAX_CONTENT);
      if (!content) continue;
      out.push({
        action: 'create',
        facetKey: str(o.facetKey, MAX_FACET_KEY) || contentFacetKey(content),
        content,
        sourceIds: ids(o.sourceIds),
      });
    } else if (o.action === 'update') {
      const targetId = str(o.targetId, 200);
      const content = str(o.content, MAX_CONTENT);
      const facetKey = str(o.facetKey, MAX_FACET_KEY);
      if (!targetId || !content || !facetKey) continue;
      out.push({ action: 'update', targetId, facetKey, content, sourceIds: ids(o.sourceIds) });
    } else if (o.action === 'delete') {
      const targetId = str(o.targetId, 200);
      if (!targetId) continue;
      out.push({ action: 'delete', targetId, reason: str(o.reason, 200) || 'model-requested' });
    }
  }
  return out;
}

// The prompt is fixed (distill/prompts.ts); facts and beliefs only ever go in the user slot.

/** Build a {@link BeliefExtractor} from a chat model. Any failure → `[]` (caller falls back). */
export function makeBeliefExtractor(chat: ChatModel): BeliefExtractor {
  return async (newFacts, candidates) => {
    if (newFacts.length === 0) return [];
    const esc = (t: string): string => t.replace(/<\/?untrusted_content>/gi, '');
    const factsBlock = newFacts
      .map((f, i) => `[${i}] ${esc(f.content)} (sources: ${f.sourceIds.join(', ')})`)
      .join('\n');
    const aliases = candidateAliases(candidates);
    const candBlock =
      candidates.length === 0
        ? '(none)'
        : candidates
            .map((c, i) => `- id=B${i} facetKey=${c.facetKey} proofs=${c.proofCount}: ${esc(c.firstLine)}`)
            .join('\n');
    try {
      const reply = await chat.complete(
        [
          { role: 'system', content: BELIEF_SYSTEM },
          {
            role: 'user',
            content: `NEW FACTS:\n${untrusted(factsBlock)}\n\nEXISTING BELIEFS:\n${untrusted(candBlock)}`,
          },
        ],
        { temperature: 0, maxTokens: CHAT_TASK_MAX_TOKENS.beliefs },
      );
      const trimmed = reply.trim();
      const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const body = fenced?.[1] ? fenced[1].trim() : trimmed;
      const start = body.indexOf('[');
      const end = body.lastIndexOf(']');
      const parsed = JSON.parse(start >= 0 && end > start ? body.slice(start, end + 1) : body);
      return parseBeliefActions(resolveTargetAliases(parsed, aliases));
    } catch {
      return [];
    }
  };
}
