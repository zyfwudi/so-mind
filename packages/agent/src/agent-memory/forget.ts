import { KIND_LESSON } from './types.js';
import { isForgetExempt, readKind } from './helpers.js';
import { AgentMemoryRecall } from './recall.js';
import {
  type ContradictionPair,
  type DocumentInterface,
  type ForgettableMemory,
  type GraphStore,
  type SweepOptions,
  type SweepResult,
  exponentialDecay,
  layerAwareDecay,
  RECOMMENDED_LAYERED_FORGET,
  readLayer,
  readSourceIds,
  recordAudit,
  supersedePairsBySource,
  sweep,
} from '@so-memory/mem';
import { hydrateShallow } from '../unified.js';
import {
  type MaintenanceReport,
  type RunMaintenanceOptions,
  runMaintenance,
} from '../maintenance.js';
import { forgetView } from '../derived-lock.js';

export class AgentMemoryForget<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryRecall<M> {
  /**
   * Manually forget memories by id. Removes them from the kernel (vector /
   * doc / fts / stats) and, when a ledger is configured, from the ledger too.
   * Kernel deletion runs first so a ledger hiccup can't strand a live memory.
   */
  async forget(ids: string[]): Promise<{ rejected: string[] }> {
    if (ids.length === 0) return { rejected: [] };
    const { allowed, rejected } = await this.partitionDeletable(ids);
    if (allowed.length === 0) return { rejected };
    // Size the cascade against the store as it is BEFORE this delete.
    const liveBefore = await this.liveLedgerCount();
    await this.removeIds(allowed);
    // An explicit delete invalidates what was derived from it.
    await this.cascadeFromSources(allowed, liveBefore);
    return { rejected };
  }

  /**
   * Split ids into those the caller may delete and those it may not. Deleting
   * needs both visibility and write permission. Unknown ids are not "rejected"
   * (nothing to protect) and pass through so stale ledger rows can be cleaned.
   */
  private async partitionDeletable(
    ids: string[],
  ): Promise<{ allowed: string[]; rejected: string[] }> {
    const docs = await this.memory.docStore.mget(ids);
    const allowed: string[] = [];
    const rejected: string[] = [];
    ids.forEach((id, i) => {
      const doc = docs[i];
      if (!doc) {
        allowed.push(id);
        return;
      }
      const u = hydrateShallow<M>(doc, { id, score: 1, source: 'forget' });
      const readable = this.passesScope(u, 'agent', undefined);
      const isOwn = u.agentId === undefined || u.agentId === this.agentId;
      const writable = this.authorizeWrite({ action: 'delete', isOwnMemory: isOwn }).allowed;
      (readable && writable ? allowed : rejected).push(id);
    });
    return { allowed, rejected };
  }

  /** Remove ids from the kernel and, when configured, the ledger. Kernel first. */
  private async removeIds(ids: string[]): Promise<void> {
    await this.layered.forget(ids);
    if (this.forgetLedger) {
      try {
        await this.forgetLedger.deleteMany(ids);
      } catch (err) {
        console.warn('AgentMemory: forget ledger cleanup failed:', err);
      }
    }
  }

  private async liveLedgerCount(): Promise<number> {
    if (!this.forgetLedger) return 0;
    return (await forgetView(this.forgetLedger).list()).filter((r) => !r.deleted).length;
  }

  /** Documents whose `sourceIds` mention any of `ids` (index-backed when the store can). */
  private async docsReferencing(ids: string[]): Promise<Array<[string, DocumentInterface<M>]>> {
    const ds = this.memory.docStore;
    if (ds.listReferencing) {
      const docs = (await ds.listReferencing(ids)) as DocumentInterface<M>[];
      return docs.filter((d) => !!d.id).map((d) => [d.id as string, d]);
    }
    if (!ds.listAll) return [];
    const wanted = new Set(ids);
    const out: Array<[string, DocumentInterface<M>]> = [];
    for await (const [id, doc] of ds.listAll()) {
      if (readSourceIds(doc.metadata as Record<string, unknown>).some((s) => wanted.has(s))) {
        out.push([id, doc]);
      }
    }
    return out;
  }

  /**
   * Source invalidation (§3.3). Called after an EXPLICIT delete (manual forget,
   * contradiction supersede). Decay-driven deletions never come here: raw
   * evidence aging out is exactly what distillation is for, and cascading it
   * would make long-term memory vanish with its source text.
   *
   *   - an L1 resting on a deleted source is dropped, and its surviving L0
   *     sources are queued (`requeuedAt`) so `consolidate` rebuilds the belief
   *     from what is left rather than leaving a half-supported one;
   *   - an L2 is left alone; the persona staleness check picks it up later.
   *
   * Guarded by the sweep safety valve: if the cascade alone would remove more
   * than `maxDropRatio` of the live store, only the sources go and the cascade
   * is skipped (audited), so one bulk delete cannot take the beliefs with it.
   */
  private async cascadeFromSources(
    deletedIds: string[],
    liveBefore: number,
    maxDropRatio = 0.5,
  ): Promise<{ dropped: string[]; requeued: string[] }> {
    const none = { dropped: [] as string[], requeued: [] as string[] };
    if (deletedIds.length === 0) return none;
    const gone = new Set(deletedIds);
    const referencing = await this.docsReferencing(deletedIds);
    const l1Victims = referencing.filter(
      ([id, d]) => !gone.has(id) && readLayer(d.metadata as Record<string, unknown>) === 'L1',
    );
    // A lesson generalises several beliefs, so losing one source only thins it
    // out. It goes when none of its evidence is left.
    const lessonVictims: Array<[string, DocumentInterface<M>]> = [];
    for (const [id, d] of referencing) {
      const meta = d.metadata as Record<string, unknown>;
      if (gone.has(id) || readKind(meta) !== KIND_LESSON) continue;
      const rest = readSourceIds(meta).filter((x) => !gone.has(x));
      const alive = rest.length > 0 ? await this.memory.docStore.mget(rest) : [];
      if (alive.every((x) => !x)) lessonVictims.push([id, d]);
    }
    const victims = [...l1Victims, ...lessonVictims];
    if (victims.length === 0) return none;

    if (maxDropRatio < 1 && liveBefore > 0 && victims.length / liveBefore > maxDropRatio) {
      void recordAudit('derived_cascade_skipped', 'global', 'system', {
        reason: 'max-drop-ratio',
        wouldDrop: victims.length,
        live: liveBefore,
      });
      return none;
    }

    // Only cascade into beliefs the caller may delete; someone else's stays.
    const { allowed } = await this.partitionDeletable(victims.map(([id]) => id));
    const allowedSet = new Set(allowed);
    const toDrop = victims.filter(([id]) => allowedSet.has(id));
    if (toDrop.length === 0) return none;

    const requeue = new Set<string>();
    for (const [id, d] of toDrop) {
      if (readLayer(d.metadata as Record<string, unknown>) !== 'L1') {
        void recordAudit('derived_dropped', id, 'system', {
          reason: 'sources-gone',
          sources: deletedIds,
        });
        continue;
      }
      const surviving = readSourceIds(d.metadata as Record<string, unknown>).filter(
        (s) => !gone.has(s),
      );
      for (const s of surviving) requeue.add(s);
      void recordAudit('derived_dropped', id, 'system', {
        reason: 'sources-gone',
        sources: deletedIds,
      });
    }
    await this.removeIds(toDrop.map(([id]) => id));

    const requeued: string[] = [];
    if (this.forgetLedger && requeue.size > 0) {
      const nowIso = new Date().toISOString();
      for (const sid of requeue) {
        const row = await this.forgetLedger.get(sid);
        if (!row || row.deleted || row.layer === 'L1' || row.layer === 'L2') continue;
        await this.forgetLedger.set(sid, { ...row, requeuedAt: nowIso });
        requeued.push(sid);
      }
    }
    return { dropped: toDrop.map(([id]) => id), requeued };
  }

  /**
   * Run the kernel's explainable forget policy (decay + contradiction +
   * interference + low-strength + TTL) over the ledger, then propagate every
   * newly soft-deleted id into the kernel via `forget`. Returns the raw
   * `SweepResult` so callers can inspect *why* each memory was dropped.
   *
   * Newly-dropped ids are found by diffing the ledger's deleted-set before and
   * after the sweep — authoritative regardless of the kernel's per-pair
   * tie-break, and it leaves the ledger tombstones intact for `gcTombstones`.
   *
   * Requires a `forgetLedger`; throws otherwise.
   */
  async sweepForget(
    opts: SweepOptions & {
      /**
       * Supersede + delete a memory once every graph fact it backs was ended
       * by a newer exclusive claim. Off by default: graph pairs are reported in
       * `contradictions` either way, but a memory can say more than its edges
       * captured, so deleting it on the graph's word alone is opt-in.
       */
      supersedeGraphConflicts?: boolean;
    } = {},
  ): Promise<SweepResult<ForgettableMemory>> {
    if (!this.forgetLedger) {
      throw new Error('AgentMemory: sweepForget requires a forgetLedger');
    }
    await this.backfillPinned();
    const before = await this.deletedLedgerIds();
    const liveBefore = await this.liveLedgerCount();
    const { supersedeGraphConflicts, ...sweepOpts } = opts;
    const graph = this.graph;
    // Default clock: weekly period, with raw evidence ageing out before beliefs
    // and beliefs before profiles (the kernel's recommended layered preset).
    const result = await sweep(forgetView(this.forgetLedger), {
      decay: layerAwareDecay(exponentialDecay(RECOMMENDED_LAYERED_FORGET.decayPeriodDays)),
      ...(graph && !sweepOpts.pairProvider
        ? { pairProvider: (surviving) => this.graphConflictPairs(graph, surviving) }
        : {}),
      supersedeProvidedPairs: supersedeGraphConflicts ?? false,
      ...sweepOpts,
    });
    if (!result.dryRun && !result.aborted) {
      const after = await this.deletedLedgerIds();
      const dropped = [...after].filter((id) => !before.has(id));
      if (dropped.length > 0) await this.memory.forget(dropped);
      // Only a contradiction supersede is an explicit "this is wrong" verdict.
      // (The ledger stores duplicates with the same deletedReason, so the
      // `supersededBy` link is what tells the two apart.)
      const rows = await Promise.all(dropped.map((id) => this.forgetLedger?.get(id)));
      const contradicted = dropped.filter((_, i) => rows[i]?.supersededBy != null);
      if (contradicted.length > 0) await this.cascadeFromSources(contradicted, liveBefore);
    }
    return result;
  }

  /**
   * Graph-settled contradictions as sweep pairs: memory A backed only edges a
   * newer exclusive claim ended, memory B backs that claim. Ledger ids are the
   * memory ids stamped onto edge `sourceIds` by `writeEntitiesFor`.
   */
  private async graphConflictPairs(
    graph: GraphStore,
    surviving: ForgettableMemory[],
  ): Promise<Array<ContradictionPair<ForgettableMemory>>> {
    const byId = new Map(surviving.map((m) => [m.id, m]));
    if (byId.size === 0) return [];
    const ids = [...byId.keys()];
    const edges = graph.edgesBySourceIds
      ? await graph.edgesBySourceIds(ids)
      : await graph.edges.list();
    const pairs: Array<ContradictionPair<ForgettableMemory>> = [];
    for (const p of supersedePairsBySource(edges, ids)) {
      const loser = byId.get(p.loserId);
      const winner = byId.get(p.winnerId);
      if (!loser || !winner) continue;
      pairs.push({
        a: winner,
        b: loser,
        winner: 'a',
        similarity: 1,
        method: 'graph',
        verdictReason: p.reason,
      });
    }
    return pairs;
  }

  /**
   * Rows written before `pinned` existed carry no flag. Decide each once from
   * its document (knowledge track / external origin) and record the answer, so
   * an upgrade cannot let the first sweep delete content it should never touch.
   */
  private async backfillPinned(): Promise<void> {
    if (!this.forgetLedger) return;
    const rows = (await forgetView(this.forgetLedger).list()).filter(
      (r) => !r.deleted && r.pinned === undefined,
    );
    if (rows.length === 0) return;
    const docs = await this.memory.docStore.mget(rows.map((r) => r.id));
    const updates: Array<[string, ForgettableMemory]> = [];
    rows.forEach((r, i) => {
      const doc = docs[i];
      const pinned = doc
        ? isForgetExempt(hydrateShallow<M>(doc, { id: r.id, score: 1, source: 'backfill' }))
        : false;
      updates.push([r.id, { ...r, pinned }]);
    });
    await this.forgetLedger.setMany(updates);
  }

  private async deletedLedgerIds(): Promise<Set<string>> {
    const all = await this.forgetLedger?.list();
    return new Set((all ?? []).filter((m) => m.deleted).map((m) => m.id));
  }

  // --------------------------------------------------------------------
  // Graph orchestration — bi-temporal routing, maintenance
  // --------------------------------------------------------------------

  /**
   * Run the hard-forget maintenance pass (§4.5): persistRetention → sweepForget
   * → graphDecaySweep → capacityEvict → evictStaleSessions, in that fixed order,
   * each step audited, `dryRun` honored. Independent background entry point —
   * recall never triggers it. Delegates sweep to `sweepForget` (ledger-diff
   * propagation) and propagates capacity/stale drops to the kernel too.
   */
  async runMaintenance(opts: RunMaintenanceOptions = {}): Promise<MaintenanceReport> {
    return runMaintenance(
      {
        ...(this.forgetLedger ? { forgetLedger: forgetView(this.forgetLedger) } : {}),
        ...(this.retentionStore ? { retentionStore: this.retentionStore } : {}),
        ...(this.graph ? { graph: this.graph } : {}),
        runSweep: (o) => this.sweepForget(o),
        propagateDeletes: (ids) => this.memory.forget(ids),
      },
      opts,
    );
  }

  // --------------------------------------------------------------------
  // Lessons — durable, deduped experience
  // --------------------------------------------------------------------
}
