import {
  type AgentRememberInput,
  type AgentRememberResult,
  KIND_METADATA_KEY,
  KIND_SESSION_RAW,
  KIND_SESSION_SUMMARY,
  SESSION_SUMMARY_ID_SUFFIX,
  KIND_MANUAL_NOTE,
  KIND_PROFILE,
  ORIGIN_METADATA_KEY,
  ORIGIN_EXTERNAL,
  SESSION_RECORD_PREFIX,
  SESSION_SUMMARY_METADATA_KEY,
  SESSION_TITLE_METADATA_KEY,
  WORKSPACE_METADATA_KEY,
} from './types.js';
import { readAgentId, readKind, errMessage, isSummaryId } from './helpers.js';
import { AgentMemoryLessons } from './lessons.js';
import {
  type DocumentInterface,
  type MemoryLayer,
  readLayer,
  readSourceIds,
  readTrack,
  recordAudit,
  redact,
  upsertEdges,
  upsertNodes,
} from '@so-memory/mem';
import { hydrateShallow } from '../unified.js';
import { SUMMARY_METADATA_KEY } from '../assemble-context.js';
import {
  type SessionSummary,
  asExtraction,
  deterministicFacts,
  sessionGist,
} from '../structured-fact.js';
import { acquireDerivedLock } from '../derived-lock.js';
import { isPrewarmEmbedder } from '../embedding/prewarm.js';
import { FACT_MAX_PER_SESSION } from '../distill/policy.js';
import {
  type BeliefAction,
  type BeliefCandidate,
  type BeliefTrust,
  planDeterministic,
  sameClaim,
  splitExactDuplicates,
  validateActions,
} from '../beliefs.js';
import {
  ARCHIVED_PROOF_COUNT_METADATA_KEY,
  CONTENT_UPDATED_AT_METADATA_KEY,
  EDITED_AT_METADATA_KEY,
  FACET_KEY_METADATA_KEY,
  HISTORY_METADATA_KEY,
  ORIGIN_SESSION_IDS_METADATA_KEY,
  TRUST_METADATA_KEY,
  contentFacetKey,
  mergeOriginSessionIds,
  mergeOriginWorkspaces,
  ORIGIN_WORKSPACES_METADATA_KEY,
  mergeSourceIds as mergeBeliefSourceIds,
  newBeliefId,
  proofCountOf,
  pushHistory,
  readFacetKey,
} from '../layered-meta.js';

/** Where a session record stands: how much of its text distillation has read. */
export interface DistillStatus {
  /** When it was last distilled; absent if never. */
  at?: string;
  /** Text came in since the last distill, or it was never distilled. */
  pending: boolean;
  /** Characters in the record now. */
  total: number;
  /** Characters already folded into beliefs. */
  seen: number;
}

/** The workspace stamped on a session record, if any. */
const RECALL_CONCURRENCY = 4;

function workspaceOf(meta: Record<string, unknown> | undefined): string | undefined {
  const v = meta?.[WORKSPACE_METADATA_KEY];
  return typeof v === 'string' && v ? v : undefined;
}

/** `originWorkspaces` entry for a belief written from `workspace`; empty when it has none. */
function originWorkspacesEntry(
  existing: unknown,
  workspace: string | undefined,
): Record<string, string[]> {
  if (!workspace) return {};
  return { [ORIGIN_WORKSPACES_METADATA_KEY]: mergeOriginWorkspaces(existing, workspace) };
}

export class AgentMemoryBeliefs<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryLessons<M> {
  /**
   * Distill a session's raw L0 memories into structured L1 facts (P1). Unlike
   * the old single-blob summary, each fact is stored as its own L1 memory so it
   * is independently retrievable (FTS/vector index the fact sentence) and
   * drill-downable back to its L0 sources. When a `factExtractor` (LLM seam) is
   * present it produces the facts; otherwise `deterministicFacts` degrades to
   * one episodic fact per L0 doc — zero-LLM, never throwing.
   *
   * Returns the created L1 ids (`l1Ids`). An empty session yields `[]` rather
   * than throwing, so the shells can call it unconditionally at session end.
   */
  async distill(sessionId: string): Promise<{ l1Ids: string[] }> {
    // Derived writes are single-writer. When another process holds the lock the
    // L0 evidence is already on disk, so skipping is lossless: the next distill
    // picks the same session up again.
    const out = await this.withDerivedLock(() => this.distillLocked(sessionId));
    return out ?? { l1Ids: [] };
  }

  private async distillLocked(sessionId: string): Promise<{ l1Ids: string[] }> {
    const collected = await this.collectLayer(sessionId, 'L0');
    // L0 cursor: Stop fires distill every turn, and beliefs now get random ids,
    // so without it the same L0 would be merged again each time.
    const fresh = await this.undistilled(collected);
    if (fresh.length === 0) return { l1Ids: [] };
    // A session record grows by appending, so only the part past the offset is new: the
    // text before it already became beliefs and must not be merged again.
    const docs = await this.unseenPart(fresh);
    if (docs.length === 0) return { l1Ids: [] };
    // Without a model nothing can tell two asks apart, so a session record is one belief
    // that is rewritten as the session grows, not one belief per turn.
    const records = this.factExtractor ? [] : fresh.filter((d) => d.id?.startsWith(SESSION_RECORD_PREFIX));
    const rest = docs.filter((d) => !records.some((r) => r.id === d.id));
    const l1Ids = [
      ...(await this.rewriteSessionBeliefs(records)),
      ...(rest.length > 0 ? await this.mergeIntoBeliefs(rest, sessionId) : []),
    ];
    await this.markDistilled(fresh.map((d) => d.id).filter((v): v is string => !!v), fresh);
    return { l1Ids };
  }

  /**
   * One belief per session record, kept under a stable id (`<record id>~b`). It is written
   * from the WHOLE record (what was asked so far), and the previous wording moves to
   * `history`, so the session reads as one belief that changes, not a belief per turn.
   */
  private async rewriteSessionBeliefs(records: DocumentInterface<M>[]): Promise<string[]> {
    const out: string[] = [];
    for (const rec of records) {
      const recId = rec.id as string;
      const content = sessionGist(rec.pageContent);
      if (!content) continue;
      const id = `${recId}~b`;
      const prior = await this.memory.docStore.get(id);
      const meta = (prior?.metadata ?? {}) as Record<string, unknown>;
      if (prior && prior.pageContent === content) {
        out.push(id);
        continue;
      }
      const sessionId = (rec.metadata as Record<string, unknown>).sessionId as string | undefined;
      const workspace = workspaceOf(rec.metadata as Record<string, unknown>);
      const res = await this.remember({
        id,
        content,
        layer: 'L1',
        sourceIds: [recId],
        salience: 0.3,
        metadata: {
          ...meta,
          ...originWorkspacesEntry(meta[ORIGIN_WORKSPACES_METADATA_KEY], workspace),
          [FACET_KEY_METADATA_KEY]: recId,
          ...(sessionId
            ? { [ORIGIN_SESSION_IDS_METADATA_KEY]: mergeOriginSessionIds(meta[ORIGIN_SESSION_IDS_METADATA_KEY], sessionId) }
            : {}),
          factType: 'episodic',
          [SUMMARY_METADATA_KEY]: content,
          ...(prior
            ? {
                [HISTORY_METADATA_KEY]: pushHistory(meta[HISTORY_METADATA_KEY], {
                  content: prior.pageContent,
                  at: new Date().toISOString(),
                }),
              }
            : {}),
        } as unknown as M,
      });
      if (res.id) out.push(res.id);
    }
    return out;
  }

  /**
   * Store a profile the user supplied from outside (an HR record, a bio, a
   * hand-written preference sheet) as an L2 memory. It is authoritative input,
   * not something distilled from conversation, so it is exempt from automatic
   * forgetting (decay, low-strength, dedup, capacity) and `promotePersona`
   * never rewrites it; only an explicit `forget` removes it. Pass `id` to
   * replace an earlier injection in place.
   */
  async injectProfile(
    content: string,
    opts: { id?: string; metadata?: M } & Pick<
      AgentRememberInput<M>,
      'scopeTags' | 'visibility' | 'allowAgents' | 'allowUsers' | 'allowRoles' | 'sessionId'
    > = {},
  ): Promise<AgentRememberResult> {
    if (!content.trim()) throw new Error('AgentMemory.injectProfile: empty content');
    const { id, metadata, ...share } = opts;
    return this.remember({
      ...share,
      ...(id ? { id } : { id: newBeliefId() }),
      content,
      layer: 'L2',
      // A sweep must not read a profile as a duplicate of itself either.
      salience: 1,
      metadata: {
        ...(metadata ?? {}),
        [KIND_METADATA_KEY]: KIND_PROFILE,
        [ORIGIN_METADATA_KEY]: ORIGIN_EXTERNAL,
      } as unknown as M,
    });
  }

  /**
   * Save a human-authored note as an L1 belief (`/remember`). Deterministic
   * merge only — an LLM is never called on this synchronous CLI path: a note
   * whose normalised content equals an existing belief's folds into it
   * (refreshing `editedAt`), anything else becomes a new belief. When another
   * writer holds the derived lock it degrades to a plain create; the next
   * merge round de-duplicates it.
   */
  async rememberNote(
    content: string,
    opts: { sessionId?: string } = {},
  ): Promise<AgentRememberResult & { merged?: boolean }> {
    const text = this.redactOnWrite ? redact(content).text : content;
    const facetKey = contentFacetKey(text);
    const editedAt = new Date().toISOString();
    const baseMeta = {
      [KIND_METADATA_KEY]: KIND_MANUAL_NOTE,
      [EDITED_AT_METADATA_KEY]: editedAt,
      [FACET_KEY_METADATA_KEY]: facetKey,
      ...originWorkspacesEntry(undefined, this.workspace),
      ...(opts.sessionId
        ? { [ORIGIN_SESSION_IDS_METADATA_KEY]: mergeOriginSessionIds(undefined, opts.sessionId) }
        : {}),
    };
    const create = (): Promise<AgentRememberResult> =>
      this.remember({
        id: newBeliefId(),
        content,
        layer: 'L1',
        metadata: baseMeta as unknown as M,
      });

    const release = await this.acquireDerived();
    if (release === null) return create();
    try {
      const hit = (await this.recallBeliefs([text])).find((c) => c.facetKey === facetKey);
      const doc = hit ? await this.memory.docStore.get(hit.id) : undefined;
      if (hit && doc) {
        const meta = doc.metadata as Record<string, unknown>;
        const res = await this.remember({
          id: hit.id,
          content: doc.pageContent,
          layer: 'L1',
          sourceIds: readSourceIds(meta),
          metadata: {
            ...meta,
            [EDITED_AT_METADATA_KEY]: editedAt,
            ...originWorkspacesEntry(meta[ORIGIN_WORKSPACES_METADATA_KEY], this.workspace),
            ...(opts.sessionId
              ? {
                  [ORIGIN_SESSION_IDS_METADATA_KEY]: mergeOriginSessionIds(
                    meta[ORIGIN_SESSION_IDS_METADATA_KEY],
                    opts.sessionId,
                  ),
                }
              : {}),
          } as unknown as M,
        });
        return { ...res, merged: true };
      }
      return await create();
    } finally {
      await release?.();
    }
  }

  /**
   * For session records: when each was last distilled, and whether it holds text past that
   * point (a session that was continued, or never distilled). Same rule as `undistilled`, so
   * what the panel flags as new is exactly what the next distill would read. Other ids and a
   * missing ledger give no entry.
   */
  async distillStatus(
    items: ReadonlyArray<{ id: string; content: string }>,
  ): Promise<Map<string, DistillStatus>> {
    const out = new Map<string, DistillStatus>();
    const ledger = this.forgetLedger;
    if (!ledger) return out;
    const records = items.filter(
      (i) => i.id.startsWith(SESSION_RECORD_PREFIX) && !isSummaryId(i.id),
    );
    const rows = await Promise.all(records.map((r) => ledger.get(r.id)));
    records.forEach((r, i) => {
      const row = rows[i];
      const pending =
        !row?.distilledAt ||
        !!row.requeuedAt ||
        (typeof row.distilledChars === 'number' && r.content.length > row.distilledChars);
      // Characters already read: all of it once caught up, 0 when never distilled or requeued.
      const seen =
        !row?.distilledAt || row.requeuedAt ? 0 : (row.distilledChars ?? r.content.length);
      out.set(r.id, {
        ...(row?.distilledAt ? { at: row.distilledAt } : {}),
        pending,
        total: r.content.length,
        seen: Math.min(seen, r.content.length),
      });
    });
    return out;
  }

  /**
   * L0 docs still to fold: never distilled, requeued, or grown since (a session record
   * longer than the offset recorded when it was last distilled). No ledger → all of them.
   */
  private async undistilled(docs: DocumentInterface<M>[]): Promise<DocumentInterface<M>[]> {
    if (!this.forgetLedger) return docs;
    const rows = await Promise.all(docs.map((d) => this.forgetLedger?.get(d.id ?? '')));
    return docs.filter((d, i) => {
      const row = rows[i];
      // A requeued L0 is merged again even though it was distilled before.
      if (!row?.distilledAt || row.requeuedAt) return true;
      return typeof row.distilledChars === 'number' && d.pageContent.length > row.distilledChars;
    });
  }

  /**
   * For records that grew since their last distill, a copy holding only the new text, so
   * facts come from what was added. Everything else passes through whole. A requeued
   * record is read whole again: a belief lost its source and has to be rebuilt from it.
   */
  private async unseenPart(docs: DocumentInterface<M>[]): Promise<DocumentInterface<M>[]> {
    if (!this.forgetLedger) return docs;
    const rows = await Promise.all(docs.map((d) => this.forgetLedger?.get(d.id ?? '')));
    return docs
      .map((d, i) => {
        const row = rows[i];
        const seen = row?.distilledAt && !row.requeuedAt ? row.distilledChars : undefined;
        if (typeof seen !== 'number' || seen <= 0 || seen >= d.pageContent.length) return d;
        return { ...d, pageContent: d.pageContent.slice(seen).trim() } as DocumentInterface<M>;
      })
      .filter((d) => d.pageContent.trim().length > 0);
  }

  private async markDistilled(ids: string[], docs: readonly DocumentInterface<M>[] = []): Promise<void> {
    if (!this.forgetLedger || ids.length === 0) return;
    const nowIso = new Date().toISOString();
    const lengthOf = new Map(docs.map((d) => [d.id, d.pageContent.length]));
    for (const id of ids) {
      const row = await this.forgetLedger.get(id);
      if (!row || row.deleted) continue;
      const { requeuedAt: _cleared, ...rest } = row;
      void _cleared;
      const chars = lengthOf.get(id);
      await this.forgetLedger.set(id, {
        ...rest,
        distilledAt: nowIso,
        ...(typeof chars === 'number' ? { distilledChars: chars } : {}),
      });
    }
  }

  /**
   * Turn a batch of L0 docs into L1 beliefs: extract facts → recall candidate
   * beliefs of the same owner → decide create/update/delete → validate → apply.
   * Runs under the derived-write lock (see `withDerivedLock`).
   */
  private async mergeIntoBeliefs(
    docs: DocumentInterface<M>[],
    sessionId: string,
  ): Promise<string[]> {
    // With a model, its answer stands, empty included ("nothing worth keeping"), and a failure
    // propagates so the session stays undistilled and the next run retries it. Only with no model
    // at all do facts come from the deterministic one-per-doc path.
    const extraction = this.factExtractor
      ? asExtraction(await this.factExtractor(docs, { priorSummary: this.priorSummaryOf(docs) }))
      : { facts: deterministicFacts(docs) };
    const effective = extraction.facts;
    // The recap is stored even when no fact survived: it is what a long session leaves behind.
    if (extraction.summary) await this.storeSessionSummary(docs, extraction.summary);
    if (effective.length === 0) return [];

    // Evidence the decider may cite, and how much to trust each piece of it.
    const allowed = new Set(docs.map((d) => d.id).filter((v): v is string => !!v));
    const untrustedSrc = new Set(
      docs
        .filter((d) => (d.metadata as Record<string, unknown>)[TRUST_METADATA_KEY] === 'untrusted')
        .map((d) => d.id)
        .filter((v): v is string => !!v),
    );
    const trustOf = (ids: readonly string[]): BeliefTrust =>
      ids.length > 0 && ids.every((i) => untrustedSrc.has(i)) ? 'untrusted' : 'trusted';

    const candidates = await this.recallBeliefs(effective.map((f) => f.content));
    const candMap = new Map(candidates.map((c) => [c.id, c]));

    // A fact that restates an existing belief verbatim needs no judgement: fold it in and keep
    // it away from the model. When every fact is such a repeat the model is not called at all.
    const { actions: repeatActions, rest } = splitExactDuplicates(effective, candidates);
    let modelActions: BeliefAction[] = [];
    if (this.beliefExtractor && rest.length > 0) {
      try {
        modelActions = await this.beliefExtractor(rest, candidates);
      } catch (err) {
        console.warn(
          'AgentMemory: beliefExtractor failed, merging deterministically:',
          errMessage(err),
        );
      }
    }
    if (modelActions.length === 0 && rest.length > 0) {
      modelActions = planDeterministic(rest, candidates);
    }
    const actions = [...repeatActions, ...modelActions];

    // A session keeps at most FACT_MAX_PER_SESSION beliefs across every run, since a hook distils
    // each turn. Only creates count against it; an update folds into a belief already counted.
    const room = this.factExtractor
      ? Math.max(0, FACT_MAX_PER_SESSION - (await this.sessionBeliefCount(sessionId)))
      : Number.POSITIVE_INFINITY;
    const { accepted, rejected } = validateActions(actions, {
      candidates: candMap,
      factCount: Math.min(effective.length, room),
      allowedSourceIds: allowed,
      trustOf,
    });
    for (const r of rejected) {
      void recordAudit(
        r.rule,
        r.action.action === 'create' ? 'create' : r.action.targetId,
        'system',
        {
          action: r.action.action,
        },
      );
    }

    // Docs of one run share a session, hence a workspace; take the first that names one.
    const workspace = docs
      .map((d) => workspaceOf(d.metadata as Record<string, unknown>))
      .find((w): w is string => !!w);

    const l1Ids: string[] = [];
    const created: Array<{ id: string; content: string }> = [];
    // The kernel embeds one document per `remember`; embedding every write up front turns N
    // serial requests into one batched pass.
    const clearPrewarm = await this.prewarmBeliefTexts(accepted);
    try {
      for (const a of accepted) {
        const id = await this.applyBeliefAction(a, sessionId, trustOf, effective, workspace);
        if (!id) continue;
        l1Ids.push(id);
        if (a.action === 'create') created.push({ id, content: a.content });
      }
    } finally {
      clearPrewarm();
    }
    await this.writeSessionEntities(created);
    return l1Ids;
  }

  /**
   * Batch-embed the text of every create/update about to be written. A miss just falls
   * through to the normal per-write embed, so this only ever saves round trips. Returns the
   * function that drops the cache; a no-op when the embedder cannot prewarm.
   */
  private async prewarmBeliefTexts(actions: readonly BeliefAction[]): Promise<() => void> {
    const embedder = this.memory.embedder;
    if (!isPrewarmEmbedder(embedder)) return () => {};
    const texts = actions
      .filter((a): a is Extract<BeliefAction, { content: string }> => a.action !== 'delete')
      .map((a) => (this.redactOnWrite ? redact(a.content).text : a.content))
      .filter((t) => t.trim().length > 0);
    if (texts.length < 2) return () => {};
    try {
      await embedder.prewarm(await this.splitForPrewarm(texts));
    } catch {
      // The per-write path embeds (and degrades) on its own.
    }
    return () => embedder.clearPrewarm();
  }

  /**
   * Which existing beliefs the merge flow would weigh against these statements,
   * without writing anything. Read-only and ACL-bound (own, readable L1 only),
   * so it doubles as an explanation of why a new fact was folded into a belief.
   */
  async previewBeliefCandidates(statements: string[]): Promise<BeliefCandidate[]> {
    return this.recallBeliefs(statements);
  }

  /**
   * Candidate beliefs for a set of new facts: one small recall per fact, merged
   * and capped. Episodic L1 only, readable by this caller, own owner only — a
   * belief someone else can see but does not own must not be rewritten here.
   * Uses an internal path rather than the public `layers` switch, whose meaning
   * is a debug filter and may change.
   */
  private async recallBeliefs(
    queries: string[],
    perQuery = 5,
    cap = 10,
  ): Promise<BeliefCandidate[]> {
    const seen = new Map<string, BeliefCandidate>();
    // Recalls are independent reads, so run them together; results are consumed in query
    // order below, which keeps the capped candidate set identical to the sequential one.
    const results: Array<Awaited<ReturnType<typeof this.layered.recall>>> = [];
    for (let i = 0; i < queries.length; i += RECALL_CONCURRENCY) {
      const slice = queries.slice(i, i + RECALL_CONCURRENCY);
      results.push(
        ...(await Promise.all(
          slice.map((q) => this.layered.recall(q, { k: perQuery * 4, readOnly: true })),
        )),
      );
    }
    for (const hits of results) {
      let taken = 0;
      for (const h of hits) {
        if (taken >= perQuery || seen.size >= cap) break;
        const meta = h.doc.metadata as Record<string, unknown>;
        if (readLayer(meta) !== 'L1' || readTrack(meta) !== 'episodic') continue;
        // A recap is not a belief: the merge must never rewrite it into one.
        if (readKind(meta) === KIND_SESSION_SUMMARY) continue;
        const id = h.id;
        if (seen.has(id)) continue;
        const u = hydrateShallow<M>(h.doc, h);
        if (!this.passesScope(u, 'agent', undefined)) continue;
        if (u.agentId !== undefined && u.agentId !== this.agentId) continue;
        seen.set(id, {
          id,
          facetKey: readFacetKey(meta, h.doc.pageContent),
          firstLine: h.doc.pageContent.split('\n')[0]?.slice(0, 200) ?? '',
          proofCount: proofCountOf(meta),
          trust: meta[TRUST_METADATA_KEY] === 'untrusted' ? 'untrusted' : 'trusted',
          contentKey: contentFacetKey(h.doc.pageContent),
        });
        taken++;
      }
    }
    return [...seen.values()];
  }

  /** Apply one validated action. Returns the L1 id it touched (create/update), if any. */
  private async applyBeliefAction(
    a: BeliefAction,
    sessionId: string,
    trustOf: (ids: readonly string[]) => BeliefTrust,
    facts: ReadonlyArray<{
      content: string;
      type: string;
      activityTime?: unknown;
      salience?: number;
      importance?: number;
    }>,
    workspace?: string,
  ): Promise<string | undefined> {
    if (a.action === 'delete') {
      await this.forget([a.targetId]);
      void recordAudit('belief_deleted', a.targetId, 'system', { reason: a.reason });
      return undefined;
    }

    // Write-time liveness: a source may have been forgotten since extraction.
    const live = await this.liveSources(a.sourceIds);
    if (live.length === 0) {
      void recordAudit(
        'belief_skipped_no_live_source',
        a.action === 'update' ? a.targetId : 'create',
      );
      return undefined;
    }
    const trust = trustOf(live);
    const fact = facts.find((f) => f.content === a.content) ?? facts[0];
    const sourceTimes = await this.sourceTimes(live);
    const timeOf = (id: string): number => sourceTimes.get(id) ?? 0;

    if (a.action === 'create') {
      const { sourceIds, archived } = mergeBeliefSourceIds([], live, timeOf);
      const res = await this.remember({
        id: newBeliefId(),
        content: a.content,
        layer: 'L1',
        sourceIds,
        metadata: {
          [FACET_KEY_METADATA_KEY]: a.facetKey || contentFacetKey(a.content),
          [ORIGIN_SESSION_IDS_METADATA_KEY]: mergeOriginSessionIds(undefined, sessionId),
          ...originWorkspacesEntry(undefined, workspace),
          ...(archived > 0 ? { [ARCHIVED_PROOF_COUNT_METADATA_KEY]: archived } : {}),
          ...(trust === 'untrusted' ? { [TRUST_METADATA_KEY]: 'untrusted' } : {}),
          factType: fact?.type ?? 'episodic',
          ...(fact?.importance !== undefined ? { importance: fact.importance } : {}),
          ...(fact?.activityTime ? { activityTime: fact.activityTime } : {}),
          [SUMMARY_METADATA_KEY]: a.content,
        } as unknown as M,
        ...(fact?.salience !== undefined ? { salience: fact.salience } : {}),
      });
      return res.id || undefined;
    }

    // update: id and facetKey never change; evidence is unioned; the previous
    // text is kept in `history` (a human edit is flagged so it is not evicted).
    const doc = await this.memory.docStore.get(a.targetId);
    if (!doc) return undefined;
    const meta = doc.metadata as Record<string, unknown>;
    const prior = readSourceIds(meta);
    const merged = mergeBeliefSourceIds(prior, live, (id) => timeOf(id) || 0);
    // The same claim in other casing / spacing is only new evidence: keep the stored wording.
    const content = sameClaim(doc.pageContent, a.content) ? doc.pageContent : a.content;
    const changed = doc.pageContent !== content;
    const archived =
      (typeof meta[ARCHIVED_PROOF_COUNT_METADATA_KEY] === 'number'
        ? (meta[ARCHIVED_PROOF_COUNT_METADATA_KEY] as number)
        : 0) + merged.archived;
    const nextMeta: Record<string, unknown> = {
      ...meta,
      [ORIGIN_SESSION_IDS_METADATA_KEY]: mergeOriginSessionIds(
        meta[ORIGIN_SESSION_IDS_METADATA_KEY],
        sessionId,
      ),
      ...originWorkspacesEntry(meta[ORIGIN_WORKSPACES_METADATA_KEY], workspace),
      ...(archived > 0 ? { [ARCHIVED_PROOF_COUNT_METADATA_KEY]: archived } : {}),
      ...(changed
        ? {
            [HISTORY_METADATA_KEY]: pushHistory(meta[HISTORY_METADATA_KEY], {
              content: doc.pageContent,
              at: new Date().toISOString(),
              ...(typeof meta[EDITED_AT_METADATA_KEY] === 'string' ? { edited: true } : {}),
            }),
          }
        : {}),
      // A trusted belief stays trusted; only untrusted-on-untrusted keeps the flag.
      ...(meta[TRUST_METADATA_KEY] === 'untrusted' && trust === 'trusted'
        ? { [TRUST_METADATA_KEY]: undefined }
        : {}),
    };
    const res = await this.remember({
      id: a.targetId,
      content,
      layer: 'L1',
      sourceIds: merged.sourceIds,
      metadata: nextMeta as unknown as M,
    });
    return res.id || a.targetId;
  }

  /** The summary last stored on the session record being distilled, to revise rather than redo. */
  private priorSummaryOf(docs: DocumentInterface<M>[]): SessionSummary | undefined {
    for (const d of docs) {
      const meta = d.metadata as Record<string, unknown>;
      const text = meta[SESSION_SUMMARY_METADATA_KEY];
      if (typeof text !== 'string' || !text) continue;
      const title = meta[SESSION_TITLE_METADATA_KEY];
      return { title: typeof title === 'string' ? title : '', text };
    }
    return undefined;
  }

  /**
   * Keep the recap on the session record itself. It is not a belief: it must not be merged,
   * folded into a profile, or recalled as a fact, and being metadata on the L0 it is none of those.
   * Only the metadata changes, so no index is rebuilt.
   */
  private async storeSessionSummary(
    docs: DocumentInterface<M>[],
    summary: SessionSummary,
  ): Promise<void> {
    const record = docs.find((d) => d.id?.startsWith(SESSION_RECORD_PREFIX));
    if (!record?.id) return;
    const doc = await this.memory.docStore.get(record.id);
    if (!doc) return;
    await this.memory.docStore.set(record.id, {
      ...doc,
      metadata: {
        ...doc.metadata,
        [SESSION_SUMMARY_METADATA_KEY]: summary.text,
        [SESSION_TITLE_METADATA_KEY]: summary.title,
      } as unknown as M,
    });
    await this.writeSummaryMemory(record.id, doc.metadata as Record<string, unknown>, summary);
  }

  /**
   * Write the L1 recap for every session record of this agent that already carries a summary in
   * its metadata but has no recap memory yet. Costs no model call: the text is already stored.
   * It exists for sessions distilled before recaps were recalled, so they need not be run again.
   * Idempotent: a recap that already exists is left alone. `dryRun` only counts.
   */
  async backfillSessionSummaries(
    opts: { dryRun?: boolean } = {},
  ): Promise<{ written: string[]; existing: number }> {
    const out = await this.withDerivedLock(async () => {
      const written: string[] = [];
      let existing = 0;
      const ds = this.memory.docStore;
      if (!ds.listAll) return { written, existing };
      const todo: Array<[string, Record<string, unknown>, SessionSummary]> = [];
      for await (const [id, doc] of ds.listAll()) {
        const meta = doc.metadata as Record<string, unknown>;
        if (!id.startsWith(SESSION_RECORD_PREFIX) || readKind(meta) !== KIND_SESSION_RAW) continue;
        const owner = readAgentId(meta);
        if (owner !== undefined && owner !== this.agentId) continue;
        const text = meta[SESSION_SUMMARY_METADATA_KEY];
        if (typeof text !== 'string' || !text) continue;
        const title = meta[SESSION_TITLE_METADATA_KEY];
        todo.push([id, meta, { title: typeof title === 'string' ? title : '', text }]);
      }
      for (const [id, meta, summary] of todo) {
        if (await ds.get(`${id}${SESSION_SUMMARY_ID_SUFFIX}`)) {
          existing++;
          continue;
        }
        if (!opts.dryRun) await this.writeSummaryMemory(id, meta, summary);
        written.push(id);
      }
      return { written, existing };
    });
    return out ?? { written: [], existing: 0 };
  }

  /**
   * The recap as an L1 memory of its own, under a stable id so every distill of the session
   * rewrites the same one. The text carries the title, so a query that names the topic finds it.
   */
  protected async writeSummaryMemory(
    recordId: string,
    recordMeta: Record<string, unknown>,
    summary: SessionSummary,
  ): Promise<void> {
    const sessionId = recordMeta.sessionId;
    await this.remember({
      id: `${recordId}${SESSION_SUMMARY_ID_SUFFIX}`,
      content: summary.title ? `${summary.title}\n${summary.text}` : summary.text,
      layer: 'L1',
      sourceIds: [recordId],
      salience: 0.6,
      ...(typeof sessionId === 'string' ? { sessionId } : {}),
      metadata: {
        [KIND_METADATA_KEY]: KIND_SESSION_SUMMARY,
        ...originWorkspacesEntry(undefined, workspaceOf(recordMeta)),
        [ORIGIN_SESSION_IDS_METADATA_KEY]:
          typeof sessionId === 'string' ? mergeOriginSessionIds(undefined, sessionId) : [],
        [SUMMARY_METADATA_KEY]: summary.text,
      } as unknown as M,
    });
  }

  /**
   * One entity call for all beliefs a run created, not one per belief. The graph links each
   * node back to every belief it came from, so the sources are the created ids together.
   */
  private async writeSessionEntities(
    created: Array<{ id: string; content: string }>,
  ): Promise<void> {
    if (!this.graph || !this.entityExtractor || created.length === 0) return;
    const first = created[0];
    if (!first) return;
    try {
      const { nodes, edges } = await this.entityExtractor(
        created.map((c) => c.content).join('\n'),
        first.id,
      );
      const ids = created.map((c) => c.id);
      const withSources = <T extends { sourceIds?: string[] }>(x: T): T => ({
        ...x,
        sourceIds: [...new Set([...(x.sourceIds ?? []), ...ids])],
      });
      if (nodes.length > 0) await upsertNodes(this.graph, nodes.map(withSources));
      if (edges.length > 0) await upsertEdges(this.graph, edges.map(withSources));
    } catch (err) {
      console.warn(
        'AgentMemory: entity extraction failed, skipping the graph write:',
        errMessage(err),
      );
    }
  }

  /** How many live beliefs of this owner already came from the session. 0 without a ledger. */
  private async sessionBeliefCount(sessionId: string): Promise<number> {
    if (!this.forgetLedger) return 0;
    const ids = (await this.forgetLedger.list())
      .filter((r) => !r.deleted && r.layer === 'L1')
      .map((r) => r.id);
    if (ids.length === 0) return 0;
    const docs = await this.memory.docStore.mget(ids);
    return docs.filter((d) => {
      const meta = d?.metadata as Record<string, unknown> | undefined;
      if (!meta || readLayer(meta) !== 'L1' || readTrack(meta) !== 'episodic') return false;
      if (readKind(meta) === KIND_SESSION_SUMMARY) return false;
      const owner = readAgentId(meta);
      if (owner !== undefined && owner !== this.agentId) return false;
      const origin = meta[ORIGIN_SESSION_IDS_METADATA_KEY];
      return Array.isArray(origin) && origin.includes(sessionId);
    }).length;
  }

  /** Source ids that still exist and are not soft-deleted in the ledger. */
  private async liveSources(ids: string[]): Promise<string[]> {
    if (!this.forgetLedger) return ids;
    const rows = await Promise.all(ids.map((id) => this.forgetLedger?.get(id)));
    return ids.filter((_, i) => !rows[i]?.deleted);
  }

  protected async sourceTimes(ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const docs = await this.memory.docStore.mget(ids);
    const stats = await this.memory.stats.mget(ids);
    ids.forEach((id, i) => {
      const stamp = (docs[i]?.metadata as Record<string, unknown> | undefined)?.[
        CONTENT_UPDATED_AT_METADATA_KEY
      ];
      out.set(id, typeof stamp === 'number' ? stamp : (stats[i]?.createdAt ?? 0));
    });
    return out;
  }

  /**
   * Take the cross-process derived-write lock for this owner. `undefined` means
   * "no ledger, nothing to coordinate"; `null` means the lock is held elsewhere.
   * The owner key is `ownerUserId ?? agentId`, matching how ownership is stamped.
   */
  protected async acquireDerived(): Promise<(() => Promise<void>) | null | undefined> {
    if (!this.forgetLedger) return undefined;
    return acquireDerivedLock(this.forgetLedger, this.userId);
  }

  /**
   * Run `fn` while holding the derived-write lock. Returns `undefined` when the
   * lock is busy (caller decides how to degrade). Without a ledger there is no
   * shared state to protect, so `fn` just runs.
   */
  protected async withDerivedLock<R>(fn: () => Promise<R>): Promise<R | undefined> {
    const release = await this.acquireDerived();
    if (release === null) return undefined;
    try {
      return await fn();
    } finally {
      await release?.();
    }
  }

  /**
   * Rebuild beliefs for L0 queued by source invalidation. Runs at the head of
   * `consolidate`, under the derived lock; a busy lock just defers to next time.
   * A queued id whose document is gone has its marker cleared instead.
   */
  protected async rebuildRequeued(): Promise<number> {
    if (!this.forgetLedger) return 0;
    const rows = (await this.forgetLedger.list()).filter((r) => !r.deleted && r.requeuedAt);
    if (rows.length === 0) return 0;
    const out = await this.withDerivedLock(async () => {
      const docs = await this.loadByIds(rows.map((r) => r.id));
      const own = docs.filter((d) => {
        const owner = readAgentId(d.metadata as Record<string, unknown>);
        return owner === undefined || owner === this.agentId;
      });
      const bySession = new Map<string, DocumentInterface<M>[]>();
      for (const d of own) {
        const sid =
          ((d.metadata as Record<string, unknown>).sessionId as string | undefined) ?? 'requeued';
        bySession.set(sid, [...(bySession.get(sid) ?? []), d]);
      }
      let rebuilt = 0;
      for (const [sid, group] of bySession) {
        const ids = await this.mergeIntoBeliefs(group, sid);
        rebuilt += ids.length;
        await this.markDistilled(group.map((d) => d.id).filter((v): v is string => !!v), group);
      }
      // Markers whose document no longer exists would otherwise stay forever.
      const present = new Set(docs.map((d) => d.id));
      for (const r of rows) {
        if (present.has(r.id)) continue;
        const { requeuedAt: _stale, ...rest } = r;
        void _stale;
        await this.forgetLedger?.set(r.id, rest);
      }
      return rebuilt;
    });
    return out ?? 0;
  }

  /** Load L0 docs for a session for distillation. Prefers the doc store's
   * index-backed `listBySession()` (O(matches), added for exactly this path),
   * degrading to the exhaustive `listAll()` full scan and then a bounded
   * `recall` when a custom backend omits them. All three work across Claude
   * Code's per-event processes AND the proxy's long-lived one (persistent
   * SQLite), unlike an in-process index. */
  private async collectLayer(
    sessionId: string,
    layer: MemoryLayer,
  ): Promise<DocumentInterface<M>[]> {
    const ds = this.memory.docStore;
    if (ds.listBySession) {
      const docs = (await ds.listBySession(sessionId)) as DocumentInterface<M>[];
      return docs.filter((doc) =>
        this.isCollectable(doc.metadata as Record<string, unknown>, layer),
      );
    }
    if (!ds.listAll) {
      // Custom backend without either enumeration primitive: fall back to the
      // (lossy) recall path rather than hard-failing (docstore.ts:29 contract).
      return this.collectLayerViaRecall(sessionId, layer);
    }
    const out: DocumentInterface<M>[] = [];
    for await (const [, doc] of ds.listAll()) {
      const meta = doc.metadata as Record<string, unknown>;
      if (meta.sessionId !== sessionId) continue;
      if (this.isCollectable(meta, layer)) out.push(doc);
    }
    return out;
  }

  /** Shared distill-eligibility predicate: right layer, session-raw only, and
   * isolated to this agent (own + untagged) so a shared store never distills
   * another agent's same-named session. `sessionId` is checked by the caller
   * (it's the index key for listBySession). */
  private isCollectable(meta: Record<string, unknown>, layer: MemoryLayer): boolean {
    if (readLayer(meta) !== layer) return false;
    if (readKind(meta) !== KIND_SESSION_RAW) return false;
    const owner = readAgentId(meta);
    return owner === undefined || owner === this.agentId;
  }

  /**
   * Fallback collection path when the doc store has no `listAll()`: a broad
   * session recall then filter by session + layer + owner. Lossy (capped at
   * k:100, may miss items) — kept only so custom backends degrade gracefully.
   */
  private async collectLayerViaRecall(
    sessionId: string,
    layer: MemoryLayer,
  ): Promise<DocumentInterface<M>[]> {
    const hits = await this.memory.recall(sessionId, {
      k: 100,
      readOnly: true,
      expand: 'parent',
    });
    return hits
      .filter((h) => {
        const meta = h.doc.metadata as Record<string, unknown>;
        if (meta.sessionId !== sessionId || readLayer(meta) !== layer) return false;
        const owner = readAgentId(meta);
        return owner === undefined || owner === this.agentId;
      })
      .map((h) => h.doc);
  }
}
