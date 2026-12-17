import {
  type PersonaSummarizerInput,
  KIND_METADATA_KEY,
  KIND_PERSONA,
  KIND_SESSION_SUMMARY,
} from './types.js';
import { errMessage, deterministicDistill, isSummaryId, readKind } from './helpers.js';
import { PERSONA_FACT_TYPES, PERSONA_INPUT_MAX_FACTS } from '../distill/policy.js';
import { AgentMemoryBeliefs } from './beliefs.js';
import {
  type DocumentInterface,
  type ForgettableMemory,
  type MemoryLayer,
  readSourceIds,
  recordAudit,
} from '@so-memory/mem';
import {
  type PersonaScope,
  HISTORY_METADATA_KEY,
  LAST_SOURCE_SEEN_AT_METADATA_KEY,
  PERSONA_SCOPE_METADATA_KEY,
  STALE_METADATA_KEY,
  mergeSourceIds as mergeBeliefSourceIds,
  newBeliefId,
  pushHistory,
} from '../layered-meta.js';

/** A live L1 fact that says something about the person, not about a project or an event. */
function isPersonalFact(d: DocumentInterface<Record<string, unknown>>): boolean {
  const meta = d.metadata as Record<string, unknown>;
  if (readKind(meta) === KIND_SESSION_SUMMARY) return false;
  const type = meta.factType;
  // Distillation always sets a type; a fact written by hand has none and is taken as personal.
  return typeof type !== 'string' || PERSONA_FACT_TYPES.has(type);
}

export class AgentMemoryPersona<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryBeliefs<M> {
  /**
   * Promote a set of L1 episodes into a single L2 profile — the low-level,
   * stateless path (explicit ids, no canonical/supersede bookkeeping). Kept for
   * benchmarks and callers that manage their own layer graph. Prefer
   * {@link promotePersona} for the evolving user/project persona.
   */
  async promote(l1Ids: string[]): Promise<{ l2Id: string }> {
    const docs = await this.loadByIds(l1Ids);
    return { l2Id: await this.summarizeInto(docs, 'L2', {}) };
  }

  /**
   * Build or evolve this agent's canonical L2 persona (§persona). Unlike the
   * stateless {@link promote}, this is the orchestrated path the shells drive:
   *
   *   1. Locate the current canonical persona via the ledger (own L2, kind
   *      `persona`, not deleted, not already superseded) → decides `mode`.
   *   2. Collect the L1 episodes not yet folded into that persona (all L1 in
   *      `'first'` mode; only those newer than the persona in `'incremental'`).
   *   3. Distill via `personaSummarizer` (→ `summarizer` → deterministic).
   *   4. Store the new persona as an L2 memory tagged `kind: 'persona'`, with
   *      `supersedes: [oldId]` when evolving.
   *   5. Mark the old canonical `supersededBy` the new id in BOTH the doc store
   *      (where the recall confidence-rerank reads it) and the ledger — never
   *      deleted, so the evolution stays auditable and drill-downable.
   *
   * Requires a forget ledger (the only enumerable store) to find the canonical
   * and the eligible L1s; without one it throws (the shells always wire one).
   */
  async promotePersona(
    opts: { scope?: PersonaScope; rebuild?: boolean } = {},
  ): Promise<{ l2Id: string; mode: 'first' | 'incremental' }> {
    if (!this.forgetLedger) {
      throw new Error('AgentMemory: promotePersona requires a forgetLedger');
    }
    const out = await this.withDerivedLock(() =>
      this.promotePersonaLocked(opts.scope ?? 'user', opts.rebuild === true),
    );
    if (!out) throw new Error('AgentMemory: promotePersona skipped — derived write lock is busy');
    return out;
  }

  /**
   * `rebuild` writes the profile again from ALL live personal facts and ignores the prior text,
   * so nothing an older prompt let in (project details) can survive. The id stays; the old text
   * goes to `history`. The default folds only facts no profile has seen, on top of the prior text.
   */
  protected async promotePersonaLocked(
    scope: PersonaScope = 'user',
    rebuild = false,
  ): Promise<{ l2Id: string; mode: 'first' | 'incremental' }> {
    if (!this.forgetLedger) {
      throw new Error('AgentMemory: promotePersona requires a forgetLedger');
    }
    const rows = await this.forgetLedger.list();
    const { canonical, foldedL1Ids } = await this.scanPersonaState(rows, scope);
    const mode: 'first' | 'incremental' = canonical ? 'incremental' : 'first';

    // Eligible L1s: those not yet folded into any persona (live or superseded).
    // A set membership test, not a timestamp compare — robust to same-ms ledger
    // rows and to L1s arriving out of createdAt order.
    const l1Rows = rows
      .filter(
        (r) =>
          !r.deleted &&
          r.layer === 'L1' &&
          !isSummaryId(r.id) &&
          (rebuild || !foldedL1Ids.has(r.id)),
      )
      // A rebuild reads the newest facts only, so a long history cannot overflow the prompt.
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, rebuild ? PERSONA_INPUT_MAX_FACTS : undefined);
    const canonicalDoc = canonical ? await this.memory.docStore.get(canonical.id) : undefined;
    const canonicalMeta = canonicalDoc?.metadata as Record<string, unknown> | undefined;
    const priorSources = canonicalMeta ? readSourceIds(canonicalMeta) : [];
    // A stale rebuild has no NEW L1, but may still have live prior sources to
    // re-read (one of them changed, or another was deleted).
    // The profile describes the person, so only facts about the person feed it. Project facts
    // and events stay in L1 (recall still finds them) but never reach the profile prompt.
    const newDocs = (await this.loadByIds(l1Rows.map((r) => r.id))).filter((d) =>
      this.feedsPersona(d),
    );
    const priorDocs = canonical && !rebuild ? await this.loadByIds(priorSources) : [];
    const l1Docs = canonical && newDocs.length === 0 ? priorDocs : newDocs;
    if (l1Docs.length === 0) {
      throw new Error('AgentMemory: promotePersona found no personal facts to distill');
    }

    const priorPersona = rebuild ? undefined : canonicalDoc?.pageContent;
    const rawBuilt = await this.buildPersona({
      l1Docs,
      mode,
      ...(priorPersona ? { priorPersona } : {}),
    });
    // The summarizer is an LLM seam: only keep ids that are real strings.
    const built = {
      ...rawBuilt,
      sourceIds: rawBuilt.sourceIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      ),
    };

    // Watermark over EVERY source the persona now rests on: it only grows, so a
    // rebuild can never make an already-seen edit look new again.
    const allSources = [...new Set([...priorDocs.map((d) => d.id as string), ...built.sourceIds])];
    const seenAt = await this.maxSourceStamp(allSources);
    const lastSourceSeenAt = Math.max(
      seenAt,
      typeof canonicalMeta?.[LAST_SOURCE_SEEN_AT_METADATA_KEY] === 'number'
        ? (canonicalMeta[LAST_SOURCE_SEEN_AT_METADATA_KEY] as number)
        : 0,
    );

    if (canonical && canonicalDoc) {
      // In place: the persona id never changes, so panel links, `<<expand:id>>`
      // and `sourceIds` pointing at it stay valid. The previous text goes to
      // `history`; sources are unioned.
      const merged = mergeBeliefSourceIds(
        priorSources.filter((id) => priorDocs.some((d) => d.id === id)),
        built.sourceIds,
        undefined,
      );
      const { [STALE_METADATA_KEY]: _clear, ...keep } = canonicalMeta ?? {};
      void _clear;
      const res = await this.remember({
        id: canonical.id,
        content: built.content,
        layer: 'L2',
        sourceIds: merged.sourceIds,
        metadata: {
          ...keep,
          [KIND_METADATA_KEY]: KIND_PERSONA,
          [PERSONA_SCOPE_METADATA_KEY]: scope,
          [LAST_SOURCE_SEEN_AT_METADATA_KEY]: lastSourceSeenAt,
          ...(built.content !== canonicalDoc.pageContent
            ? {
                [HISTORY_METADATA_KEY]: pushHistory(canonicalMeta?.[HISTORY_METADATA_KEY], {
                  content: canonicalDoc.pageContent,
                  at: new Date().toISOString(),
                }),
              }
            : {}),
        } as unknown as M,
      });
      return { l2Id: res.id || canonical.id, mode };
    }

    const result = await this.remember({
      id: newBeliefId(),
      content: built.content,
      layer: 'L2',
      sourceIds: built.sourceIds,
      metadata: {
        [KIND_METADATA_KEY]: KIND_PERSONA,
        [PERSONA_SCOPE_METADATA_KEY]: scope,
        [LAST_SOURCE_SEEN_AT_METADATA_KEY]: lastSourceSeenAt,
      } as unknown as M,
    });
    return { l2Id: result.id, mode };
  }

  /**
   * Live L1 facts about the person that no profile has folded in yet. Project facts are
   * left out: they never fold, so counting them would keep the profile trigger firing.
   */
  protected async pendingPersonalFacts(
    rows: ForgettableMemory[],
    foldedL1Ids: Set<string>,
  ): Promise<DocumentInterface<M>[]> {
    const ids = rows
      .filter((r) => !r.deleted && r.layer === 'L1' && !isSummaryId(r.id) && !foldedL1Ids.has(r.id))
      .map((r) => r.id);
    return (await this.loadByIds(ids)).filter((d) => this.feedsPersona(d));
  }

  /**
   * With a fact extractor, only facts it classified as personal feed the profile. Without one
   * the zero-LLM path labels every fact `episodic` because it cannot tell them apart, so
   * nothing is filtered and the profile degrades to the plain join, as before.
   */
  private feedsPersona(d: DocumentInterface<M>): boolean {
    if (!this.factExtractor) {
      return readKind(d.metadata as Record<string, unknown>) !== KIND_SESSION_SUMMARY;
    }
    return isPersonalFact(d as DocumentInterface<Record<string, unknown>>);
  }

  /** Newest `contentUpdatedAt ?? createdAt` among the given ids (0 when none resolve). */
  private async maxSourceStamp(ids: string[]): Promise<number> {
    // A summarizer (LLM) can hand back junk ids; they must not reach the stores.
    const valid = ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (valid.length === 0) return 0;
    const times = await this.sourceTimes(valid);
    return Math.max(0, ...times.values());
  }

  /**
   * Threshold trigger for {@link promotePersona} (§persona). Counts the L1
   * facts not yet folded into any persona and promotes only once that reaches
   * `interval` (default 15). A no-op — returning `{ promoted: false }` —
   * otherwise, so a shell can call it after every `distill` cheaply. The count
   * is derived from the persisted ledger, NOT an in-process counter: Claude Code
   * spawns a fresh process per hook event, so any in-memory tally would reset
   * (see `capture`'s statelessness note).
   *
   * NOTE: since P1, `distill` emits several structured L1 *facts* per session
   * (not one episode), so this counts facts, not sessions — the default is
   * raised from 5 to 15 so promotion still triggers roughly every few sessions.
   */
  async maybePromotePersona(
    opts: { interval?: number; scope?: PersonaScope } = {},
  ): Promise<
    { promoted: false } | { promoted: true; l2Id: string; mode: 'first' | 'incremental' }
  > {
    const interval = opts.interval ?? 15;
    const scope = opts.scope ?? 'user';
    if (!this.forgetLedger) return { promoted: false };
    const rows = await this.forgetLedger.list();
    const { canonical, foldedL1Ids } = await this.scanPersonaState(rows, scope);
    const newL1Count = (await this.pendingPersonalFacts(rows, foldedL1Ids)).length;

    // Staleness is checked here (consolidate time), never on the recall path.
    const staleness = canonical ? await this.personaStaleness(canonical.id) : undefined;
    if (newL1Count < interval && !staleness) return { promoted: false };

    const out = await this.withDerivedLock(async () => {
      try {
        return await this.promotePersonaLocked(scope);
      } catch (err) {
        // A stale persona we could not rebuild stays injectable, flagged, rather
        // than silently presenting old claims as current.
        if (staleness && canonical) await this.flagStale(canonical.id, errMessage(err));
        return undefined;
      }
    });
    // Lock busy → another writer is already evolving the persona; try next time.
    if (!out) return { promoted: false };
    return { promoted: true, l2Id: out.l2Id, mode: out.mode };
  }

  /**
   * Why a persona needs rebuilding, or `undefined` if it is current. Two
   * triggers: a source L1 was deleted, or one was rewritten after the persona
   * last looked (`contentUpdatedAt > lastSourceSeenAt`).
   */
  private async personaStaleness(
    personaId: string,
  ): Promise<{ reason: 'source-deleted' | 'source-updated' } | undefined> {
    const doc = await this.memory.docStore.get(personaId);
    if (!doc) return undefined;
    const meta = doc.metadata as Record<string, unknown>;
    const sources = readSourceIds(meta);
    if (sources.length === 0) return undefined;
    const sourceDocs = await this.memory.docStore.mget(sources);
    if (sourceDocs.some((d) => !d)) return { reason: 'source-deleted' };
    const seen =
      typeof meta[LAST_SOURCE_SEEN_AT_METADATA_KEY] === 'number'
        ? (meta[LAST_SOURCE_SEEN_AT_METADATA_KEY] as number)
        : undefined;
    // No watermark (persona predates it): cannot tell, so do not churn.
    if (seen === undefined) return undefined;
    const newest = await this.maxSourceStamp(sources);
    return newest > seen ? { reason: 'source-updated' } : undefined;
  }

  /** Mark a persona stale in place (doc store is the render authority). */
  private async flagStale(personaId: string, why: string): Promise<void> {
    try {
      const doc = await this.memory.docStore.get(personaId);
      if (!doc) return;
      await this.memory.docStore.set(personaId, {
        ...doc,
        metadata: {
          ...(doc.metadata as Record<string, unknown>),
          [STALE_METADATA_KEY]: true,
        } as unknown as M,
      });
      void recordAudit('persona_marked_stale', personaId, 'system', { why });
    } catch (err) {
      console.warn(`AgentMemory: could not flag persona ${personaId} stale:`, errMessage(err));
    }
  }

  /**
   * Mark a persona superseded by a newer one in both stores the recall path
   * consults: the doc store (where the confidence-rerank's `defaultSignalOf`
   * reads `supersededBy` off metadata) and the ledger (cold-start pool + rerank
   * fallback). Best-effort per store — a miss in one is warned, not thrown, so a
   * partial update can't strand the promotion that already succeeded.
   */
  private async markSuperseded(oldId: string, newId: string): Promise<void> {
    try {
      const doc = await this.memory.docStore.get(oldId);
      if (doc) {
        const meta = { ...(doc.metadata as Record<string, unknown>), supersededBy: newId };
        await this.memory.docStore.set(oldId, { ...doc, metadata: meta as unknown as M });
      }
    } catch (err) {
      console.warn(`AgentMemory: persona supersede (docStore) failed for ${oldId}:`, err);
    }
    if (this.forgetLedger) {
      try {
        const row = await this.forgetLedger.get(oldId);
        if (row) await this.forgetLedger.set(oldId, { ...row, supersededBy: newId });
      } catch (err) {
        console.warn(`AgentMemory: persona supersede (ledger) failed for ${oldId}:`, err);
      }
    }
  }

  /**
   * Persona distillation with the same graceful fallback chain as `distill`:
   * dedicated `personaSummarizer` → generic `summarizer` (fed just the docs) →
   * zero-LLM `deterministicDistill`. Never throws for a missing seam.
   */
  private async buildPersona(
    input: PersonaSummarizerInput<M>,
  ): Promise<{ content: string; sourceIds: string[] }> {
    if (this.personaSummarizer) return this.personaSummarizer(input);
    if (this.summarizer) return this.summarizer(input.l1Docs);
    return deterministicDistill(input.l1Docs);
  }

  // --------------------------------------------------------------------
  // Forget — manual delete + policy-driven sweep over the ledger
  // --------------------------------------------------------------------

  private async summarizeInto(
    docs: DocumentInterface<M>[],
    layer: MemoryLayer,
    extraMeta: Record<string, unknown>,
  ): Promise<string> {
    if (docs.length === 0) {
      throw new Error(`AgentMemory: no source documents to distill into ${layer}`);
    }
    // Summarizer is the LLM seam (§决策2): the shell injects a real one. Absent
    // → degrade to a deterministic first-sentence join rather than throwing, so
    // distill still sediments a (coarser) higher-layer memory with zero LLM.
    const { content, sourceIds } = this.summarizer
      ? await this.summarizer(docs)
      : deterministicDistill(docs);
    const result = await this.remember({
      content,
      layer,
      sourceIds,
      metadata: extraMeta as M,
    });
    return result.id;
  }
}
