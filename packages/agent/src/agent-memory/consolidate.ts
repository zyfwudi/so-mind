import { type SharingSpec, sameSharing, sharingWriteActions } from '../acl.js';
import { hydrateShallow } from '../unified.js';
import { ReadOnlyMemoryError, WriteDeniedError } from './types.js';
import type { ConsolidateState, ConsolidateResult } from './types.js';

export interface ConsolidateGateOptions {
  minIntervalMs?: number;
  minNewL1?: number;
  lockTtlMs?: number;
  now?: number;
}
import { errMessage, isSummaryId, readAgentId } from './helpers.js';
import { SESSION_RECORD_PREFIX } from './types.js';
import { AgentMemoryProject } from './project.js';
import { AgentMemory } from '../agent-memory.js';
import type { DocumentInterface } from '@so-memory/mem';
import { LESSON_INPUT_MAX_FACTS } from '../distill/policy.js';

export class AgentMemoryConsolidation<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryProject<M> {
  /**
   * Background consolidation entry point (P2). This is the heavy, idle-time work
   * — persona evolution + contradiction sweep + cross-session reflection — moved
   * OFF the request path. The shells call it after a session ends (proxy idle /
   * hook SessionEnd); it self-gates so calling it too often is a cheap no-op.
   *
   * Gate (all must hold, or it returns `{ ran: false }`):
   *   - at least `minIntervalMs` since the last successful consolidate (default
   *     24h) — read from a ledger sentinel, so it survives Claude Code's
   *     per-event process model;
   *   - at least `minNewL1` new (unfolded) L1 facts banked (default 5);
   *   - the single-flight lock is free (CAS on the sentinel's `lockedAt`, TTL'd
   *     so a crashed run self-heals).
   *
   * Four phases: orient (read persona state) → gather (new L1 docs) →
   * consolidate (promotePersona + supersede-contradiction sweep + reflection) →
   * prune (stamp `lastConsolidatedAt`, release lock). Reflection only runs when a
   * `reflectionExtractor` is present — it never fabricates lessons.
   */
  async consolidate(opts: ConsolidateGateOptions & { lockTtlMs?: number } = {}): Promise<ConsolidateResult> {
    if (!this.forgetLedger) return { ran: false, reason: 'no-ledger' };
    // Beliefs that lost a source are rebuilt from the remaining evidence first,
    // independent of the interval / new-L1 gates below (cheap no-op when empty).
    await this.rebuildRequeued();
    const now = opts.now ?? Date.now();

    // --- gate: interval + new-L1 count + lock --------------------------------
    const gate = await this.consolidateGate(opts);
    if ('reason' in gate) return { ran: false, reason: gate.reason };
    const { state, personalPending, unreflected } = gate;

    // --- single-flight lock (CAS on sentinel, TTL'd) -------------------------
    await this.writeConsolidateState({ ...state, lockedAt: now });

    // Derived-write lock (cross-process, atomic). Held for the whole run so the
    // persona rebuild below sees a stable L1 set; promotion calls the unlocked
    // core directly because the lock is not reentrant.
    const releaseDerived = await this.acquireDerived();
    if (this.forgetLedger && !releaseDerived) {
      await this.writeConsolidateState({ ...state, lockedAt: undefined });
      return { ran: false, reason: 'locked' };
    }

    try {
      // --- consolidate: persona evolution --------------------------------
      let personaPromoted = false;
      // Nothing personal to fold is not an error: the profile simply stays as it is.
      if (personalPending.length > 0) {
        try {
          const res = await this.promotePersonaLocked();
          personaPromoted = !!res.l2Id;
        } catch (err) {
          // Non-fatal; the sweep/reflection still run.
          console.warn('AgentMemory: consolidate persona promotion skipped:', errMessage(err));
        }
      }

      // --- consolidate: supersede contradictory facts --------------------
      const sweepResult = await this.sweepForget({ supersedeContradictions: true });

      // --- consolidate: reflection into cross-session lessons ------------
      let lessonsCreated = 0;
      let reflectedUpTo = state.lastReflectedAt;
      let reflectionFailed = false;
      if (this.reflectionExtractor) {
        // Oldest first and capped, so a large backlog is read over several runs, not cut off.
        const batch = [...unreflected]
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
          .slice(0, LESSON_INPUT_MAX_FACTS);
        const l1Docs = await this.loadByIds(batch.map((r) => r.id));
        let lessons: Awaited<ReturnType<NonNullable<typeof this.reflectionExtractor>>> = [];
        try {
          lessons = await this.reflectionExtractor(l1Docs);
          reflectedUpTo = batch.at(-1)?.createdAt ?? reflectedUpTo;
        } catch (err) {
          // Keep the cursor: advancing it would drop this batch for good.
          reflectionFailed = true;
          console.warn('AgentMemory: consolidate reflection failed, will retry:', errMessage(err));
        }
        for (const lesson of lessons) {
          await this.saveLesson({
            content: lesson.content,
            source: 'consolidation',
            sourceIds: lesson.sourceIds,
            confidence: lesson.confidence !== undefined ? lesson.confidence / 100 : 0.7,
            tags: ['cross-session'],
            ...(lesson.title ? { context: lesson.title } : {}),
          });
          lessonsCreated++;
        }
      }

      // --- prune: stamp completion, release lock -------------------------
      await this.writeConsolidateState({
        lastConsolidatedAt: now,
        ...(reflectedUpTo ? { lastReflectedAt: reflectedUpTo } : {}),
      });
      return {
        ran: true,
        personaPromoted,
        lessonsCreated,
        // With `supersedeContradictions`, detected contradictions were acted on
        // (loser superseded + deleted); report the count for explainability.
        contradictionsSuperseded: sweepResult.contradictions.length,
        ...(reflectionFailed ? { reflectionFailed } : {}),
      };
    } catch (err) {
      // Release the lock on failure so a transient error doesn't wedge future
      // runs for a whole TTL; keep the prior lastConsolidatedAt (don't advance).
      await this.writeConsolidateState({ ...state, lockedAt: undefined });
      throw err;
    } finally {
      await releaseDerived?.();
    }
  }

  /**
   * Would `consolidate` do work right now? Same gate as `consolidate` (interval, new-L1 count,
   * live lock) but reads only, so a shell can decide cheaply whether to start a long run in the
   * background instead of waiting on one inside a short-lived hook.
   */
  async consolidateDue(opts: ConsolidateGateOptions = {}): Promise<boolean> {
    return !('reason' in (await this.consolidateGate(opts)));
  }

  private async consolidateGate(opts: ConsolidateGateOptions): Promise<
    | { reason: 'no-ledger' | 'too-soon' | 'not-enough-l1' | 'locked' }
    | {
        state: ConsolidateState;
        personalPending: Awaited<ReturnType<AgentMemoryConsolidation<M>['pendingPersonalFacts']>>;
        unreflected: Array<{ id: string; createdAt: string }>;
      }
  > {
    if (!this.forgetLedger) return { reason: 'no-ledger' };
    const minIntervalMs = opts.minIntervalMs ?? 24 * 60 * 60 * 1000;
    const minNewL1 = opts.minNewL1 ?? 5;
    const lockTtlMs = opts.lockTtlMs ?? 10 * 60 * 1000;
    const now = opts.now ?? Date.now();

    const state = await this.readConsolidateState();
    if (state.lastConsolidatedAt && now - state.lastConsolidatedAt < minIntervalMs) {
      return { reason: 'too-soon' };
    }
    const rows = await this.forgetLedger.list();
    const { foldedL1Ids } = await this.scanPersonaState(rows);
    // Two inputs, two cursors: the profile takes personal facts no profile has folded yet, and
    // reflection takes every fact newer than the last reflection (project facts never fold).
    const personalPending = await this.pendingPersonalFacts(rows, foldedL1Ids);
    const unreflected = rows.filter(
      (r) =>
        !r.deleted &&
        r.layer === 'L1' &&
        !isSummaryId(r.id) &&
        (!state.lastReflectedAt || r.createdAt > state.lastReflectedAt),
    );
    if (Math.max(personalPending.length, unreflected.length) < minNewL1) {
      return { reason: 'not-enough-l1' };
    }
    if (state.lockedAt && now - state.lockedAt < lockTtlMs) return { reason: 'locked' };
    return { state, personalPending, unreflected };
  }

  /**
   * Distill one session record now: read only the text added since its last distill. It runs as
   * the agent that wrote the record, because `distill` only takes its own agent's records. The
   * panel calls this for a session the agent has not finished (or has continued) so the user does
   * not wait for the hook. Undefined = unknown or not readable (same answer); throws when the id
   * is not a session record.
   */
  async distillRecord(
    recordId: string,
  ): Promise<{ l1Ids: string[]; skipped?: 'busy' } | undefined> {
    const u = await this.get(recordId);
    if (!u) return undefined;
    const meta = u.metadata as Record<string, unknown>;
    const sessionId = meta.sessionId;
    if (!recordId.startsWith(SESSION_RECORD_PREFIX) || typeof sessionId !== 'string') {
      throw new Error('AgentMemory.distillRecord: not a session record');
    }
    const owner = readAgentId(meta);
    const as =
      owner === undefined || owner === this.agentId
        ? this
        : new AgentMemory<M>({
            memory: this.memory,
            agentId: owner,
            userId: this.userId,
            forgetLedger: this.forgetLedger,
            graph: this.graph,
            redactOnWrite: false,
            ...(this.summarizer ? { summarizer: this.summarizer } : {}),
            ...(this.personaSummarizer ? { personaSummarizer: this.personaSummarizer } : {}),
            ...(this.factExtractor ? { factExtractor: this.factExtractor } : {}),
            ...(this.reflectionExtractor ? { reflectionExtractor: this.reflectionExtractor } : {}),
            ...(this.entityExtractor ? { entityExtractor: this.entityExtractor } : {}),
          });
    // `distill` returns [] both when the session is caught up and when another writer holds the
    // lock; the status read after it tells the two apart.
    const out = await as.distill(sessionId);
    const left = (await as.distillStatus([{ id: recordId, content: u.content }])).get(recordId);
    const busy = left?.pending === true && out.l1Ids.length === 0;
    return { l1Ids: out.l1Ids, ...(busy ? { skipped: 'busy' as const } : {}) };
  }

  /** Ledger sentinel id holding this agent's consolidate cursor + lock. */
  private consolidateStateId(): string {
    return `consolidate-state:${this.agentId}`;
  }

  /**
   * Read the consolidate sentinel from the ledger. Stored as JSON in a dedicated
   * row's `content`; a missing/corrupt row reads as empty state (self-heals into
   * one extra consolidation, never a crash).
   */
  private async readConsolidateState(): Promise<ConsolidateState> {
    if (!this.forgetLedger) return {};
    try {
      const row = await this.forgetLedger.get(this.consolidateStateId());
      if (!row) return {};
      const parsed = JSON.parse(row.content) as ConsolidateState;
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  }

  /** Write the consolidate sentinel. Best-effort — a write miss is warned. */
  private async writeConsolidateState(state: ConsolidateState): Promise<void> {
    if (!this.forgetLedger) return;
    const id = this.consolidateStateId();
    const nowIso = new Date().toISOString();
    try {
      await this.forgetLedger.set(id, {
        id,
        content: JSON.stringify(state),
        createdAt: nowIso,
        updatedAt: nowIso,
        lastAccessedAt: nowIso,
        accessCount: 0,
        // Control state, not a memory; `forgetView` keeps forget passes off it.
        strength: 1,
        importance: 1,
        reinforcements: 0,
      });
    } catch (err) {
      console.warn('AgentMemory: consolidate state write failed:', errMessage(err));
    }
  }

  /**
   * One-time migration for data written before the person identity existed.
   *
   * Back then `ownerUserId` defaulted to the writing agent's own id, so each
   * agent's memory belongs to a "person" no other agent shares and is invisible to
   * every other agent (and to the panel). Re-owning a memory means rewriting it as
   * this person, but a plain `remember({ id })` re-stamps `agentId` too and would
   * erase who wrote it, so each memory is rewritten through a facade bound to its
   * ORIGINAL agent and this person. The index copies (vector metadata, principals)
   * refresh with the write; id, layer, sources, session and ledger history are kept.
   *
   * `dryRun` (the default) only counts. A real run takes the derived-write lock,
   * skips anything that changed under it, and is idempotent: a second run finds
   * nothing left. Copy the database first; the caller owns that because the
   * facade does not know the file path.
   */
  async adoptLegacyOwnership(opts: { dryRun?: boolean; limit?: number } = {}): Promise<{
    dryRun: boolean;
    found: number;
    adopted: number;
    skipped: number;
    sample: Array<{ id: string; agentId: string; was: string }>;
    byAgent: Record<string, number>;
  }> {
    const dryRun = opts.dryRun ?? true;
    // Legacy = owner is the writer's own agentId (the old default). A real, distinct
    // owner id was set on purpose and is never touched.
    const legacy = await this.scanForeignOwned((owner, agentId) => owner === agentId);
    const byAgent: Record<string, number> = {};
    for (const l of legacy) byAgent[l.agentId] = (byAgent[l.agentId] ?? 0) + 1;
    const base = {
      dryRun,
      found: legacy.length,
      sample: legacy.slice(0, 5).map((l) => ({ id: l.id, agentId: l.agentId, was: l.owner })),
      byAgent,
    };
    if (dryRun || legacy.length === 0) return { ...base, adopted: 0, skipped: 0 };

    const todo = opts.limit ? legacy.slice(0, Math.max(0, Math.trunc(opts.limit))) : legacy;
    const outcome = await this.withDerivedLock(async () => {
      let adopted = 0;
      let skipped = 0;
      const facades = new Map<string, AgentMemory<M>>();
      for (const item of todo) {
        // Re-read: another process may have changed or removed it since the scan.
        const doc = (await this.memory.docStore.get(item.id)) as DocumentInterface<M> | undefined;
        const meta = doc?.metadata as Record<string, unknown> | undefined;
        if (!doc || !meta || meta.ownerUserId !== item.owner || meta.agentId !== item.agentId) {
          skipped++;
          continue;
        }
        let as = facades.get(item.agentId);
        if (!as) {
          as = new AgentMemory<M>({
            memory: this.memory,
            agentId: item.agentId,
            userId: this.userId,
            forgetLedger: this.forgetLedger,
            graph: this.graph,
            redactOnWrite: false, // content is already stored; never alter it here
          });
          facades.set(item.agentId, as);
        }
        const { principals: _stale, ...rest } = meta;
        void _stale;
        try {
          await as.remember({
            id: item.id,
            content: doc.pageContent,
            metadata: rest as unknown as M,
            ...(typeof meta.layer === 'string' ? { layer: meta.layer as 'L0' | 'L1' | 'L2' } : {}),
            ...(Array.isArray(meta.sourceIds) ? { sourceIds: meta.sourceIds as string[] } : {}),
          });
          adopted++;
        } catch (err) {
          skipped++;
          console.warn(`AgentMemory: could not adopt ${item.id}:`, errMessage(err));
        }
      }
      return { adopted, skipped };
    });
    // Lock busy: nothing was written.
    if (!outcome) return { ...base, adopted: 0, skipped: todo.length };
    return { ...base, ...outcome };
  }

  /**
   * Replace WHO CAN READ one memory, leaving its text, layer, sources and author
   * untouched. `spec` is the whole sharing state (see `normalizeSharing`), so a
   * channel it does not list is cleared.
   *
   * Returns undefined for an unknown or unreadable id (indistinguishable),
   * `{ busy: true }` when the derived-write lock is held elsewhere (nothing was
   * written), and `changed: false` when the memory already has this sharing.
   * Throws `ReadOnlyMemoryError` for a memory whose sharing may not be changed
   * and `WriteDeniedError` when the caller's role forbids it.
   *
   * Rewritten through a facade bound to the ORIGINAL agent, like adoption: a plain
   * `remember({ id })` would re-stamp `agentId` and erase who wrote it.
   */
  async setSharing(
    id: string,
    spec: SharingSpec,
  ): Promise<{ id: string; changed: boolean; busy?: false } | { busy: true } | undefined> {
    const doc = (await this.memory.docStore.get(id)) as DocumentInterface<M> | undefined;
    if (!doc) return undefined;
    const u = hydrateShallow<M>(doc, { id, score: 1, source: 'sharing' });
    if (!this.passesScope(u, 'agent', undefined)) return undefined;

    // Role first: a forbidden role is a 403 whatever the memory is, and the id is
    // already known readable here, so this reveals nothing.
    for (const action of sharingWriteActions(spec)) {
      const d = this.authorizeWrite({ action, isOwnMemory: true });
      if (!d.allowed) throw new WriteDeniedError(`write denied (${d.rule}): ${d.reason}`, d.rule);
    }
    const verdict = this.sharingEditability(u);
    if (!verdict.editable) throw new ReadOnlyMemoryError(verdict.reason);
    if (sameSharing(this.sharingOf(u), spec)) return { id, changed: false };

    const outcome = await this.withDerivedLock(async () => {
      // Re-read under the lock: a consolidation may have rewritten it meanwhile.
      const fresh = (await this.memory.docStore.get(id)) as DocumentInterface<M> | undefined;
      if (!fresh) return undefined;
      const meta = fresh.metadata as Record<string, unknown>;
      const {
        principals: _p,
        visibility: _v,
        scopeTags: _t,
        allowAgents: _a,
        allowUsers: _u,
        allowRoles: _r,
        taskId: _k,
        ...rest
      } = meta;
      void [_p, _v, _t, _a, _u, _r, _k];
      const author = typeof meta.agentId === 'string' ? meta.agentId : this.agentId;
      const as = new AgentMemory<M>({
        memory: this.memory,
        agentId: author,
        userId: this.userId,
        forgetLedger: this.forgetLedger,
        graph: this.graph,
        redactOnWrite: false, // content is already stored; never alter it here
      });
      const res = await as.remember({
        id,
        content: fresh.pageContent,
        metadata: rest as unknown as M,
        visibility: spec.visibility,
        ...(spec.scopeTags.length > 0 ? { scopeTags: spec.scopeTags } : {}),
        ...(spec.allowAgents.length > 0 ? { allowAgents: spec.allowAgents } : {}),
        ...(spec.allowUsers.length > 0 ? { allowUsers: spec.allowUsers } : {}),
        ...(spec.allowRoles.length > 0 ? { allowRoles: spec.allowRoles } : {}),
        ...(spec.taskId ? { taskId: spec.taskId } : {}),
        ...(typeof meta.layer === 'string' ? { layer: meta.layer as 'L0' | 'L1' | 'L2' } : {}),
        ...(Array.isArray(meta.sourceIds) ? { sourceIds: meta.sourceIds as string[] } : {}),
      });
      if (res.deduped || res.tombstoned) throw new Error('AgentMemory: sharing write suppressed');
      return { id: res.id || id, changed: true };
    });
    if (outcome === undefined && !(await this.memory.docStore.get(id))) return undefined;
    return outcome ?? { busy: true };
  }
}
