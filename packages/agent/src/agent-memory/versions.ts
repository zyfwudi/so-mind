import { AgentMemoryCore } from './core.js';
import { type DocumentInterface, readTrack } from '@so-memory/mem';
import { hydrateShallow } from '../unified.js';
import {
  type ReconcileVersionsOutcome,
  type VersionCandidate,
  INGESTED_AT_METADATA_KEY,
  SOURCE_URI_METADATA_KEY,
  SUPERSEDED_BY_METADATA_KEY,
  planVersionSupersession,
} from '../knowledge/index.js';

export class AgentMemoryVersions<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryCore<M> {
  /**
   * `KnowledgeTarget` seam: callers pass the facade itself to `ingestKnowledge*`
   * (tests, Panel), so the instance needs the hook under the target's name.
   */
  reconcileVersions(opts: { sourceUris: string[] }): Promise<ReconcileVersionsOutcome> {
    return this.reconcileKnowledgeVersions(opts);
  }

  /**
   * Hide stale versions of knowledge documents that share a `sourceUri`.
   *
   * Knowledge ids are content hashes, so re-ingesting an edited file adds a new
   * document and leaves the old one recallable beside it. The newest version of
   * each source wins; older ones get `supersededBy` in the doc store and the
   * ledger, which the confidence rerank turns into a demotion. Nothing is
   * deleted, so a wrong call is reversible and `revive` undoes it when the file
   * goes back to an older content.
   *
   * With no `sourceUris` it scans every knowledge document, which is how
   * versions left behind by a bug or a manual import get cleaned up. Only
   * documents this caller may delete are touched.
   */
  async reconcileKnowledgeVersions(
    opts: { sourceUris?: string[]; dryRun?: boolean; legacyGapMs?: number } = {},
  ): Promise<ReconcileVersionsOutcome & { undated: string[] }> {
    const wanted = opts.sourceUris ? new Set(opts.sourceUris) : undefined;
    const ds = this.memory.docStore;
    const out: ReconcileVersionsOutcome & { undated: string[] } = {
      superseded: [],
      revived: [],
      undated: [],
    };
    if (typeof ds.listAll !== 'function') return out;

    const docsById = new Map<string, DocumentInterface<M>>();
    const candidates: VersionCandidate[] = [];
    const uriOf = new Map<string, string>();
    for await (const [id, doc] of ds.listAll()) {
      const meta = doc.metadata as Record<string, unknown>;
      if (readTrack(meta) !== 'knowledge') continue;
      const uri = meta[SOURCE_URI_METADATA_KEY];
      if (typeof uri !== 'string' || !uri) continue;
      if (wanted && !wanted.has(uri)) continue;
      // Sub-vector views point back at a parent; versions are judged on parents only.
      if (meta.parentId !== undefined || meta.chunkIndex !== undefined) continue;
      const u = hydrateShallow<M>(doc, { id, score: 1, source: 'reconcile' });
      if (!this.passesScope(u, 'agent', undefined)) continue;
      const isOwn = u.agentId === undefined || u.agentId === this.agentId;
      if (!this.authorizeWrite({ action: 'delete', isOwnMemory: isOwn }).allowed) continue;

      const ingestedAt = meta[INGESTED_AT_METADATA_KEY];
      const fallback = meta.contentUpdatedAt;
      const exact = typeof ingestedAt === 'number';
      const stamp = exact ? ingestedAt : typeof fallback === 'number' ? fallback : undefined;
      docsById.set(id, doc);
      uriOf.set(id, uri);
      candidates.push({
        id,
        // Owner is part of the key: two users' copies of one path are not versions of each other.
        groupKey: JSON.stringify([u.ownerUserId ?? u.agentId ?? '', uri]),
        ...(stamp !== undefined ? { stamp } : {}),
        exact,
        superseded: meta[SUPERSEDED_BY_METADATA_KEY] != null,
      });
    }

    const plan = planVersionSupersession(candidates, {
      ...(opts.legacyGapMs !== undefined ? { legacyGapMs: opts.legacyGapMs } : {}),
    });
    out.undated = plan.undated;
    out.superseded = plan.supersede.map((s) => ({ ...s, sourceUri: uriOf.get(s.id) ?? '' }));
    out.revived = plan.revive;
    if (opts.dryRun) return out;

    const writes: Array<[string, DocumentInterface<M>]> = [];
    for (const s of plan.supersede) {
      const doc = docsById.get(s.id);
      if (!doc) continue;
      const meta = {
        ...(doc.metadata as Record<string, unknown>),
        [SUPERSEDED_BY_METADATA_KEY]: s.by,
      };
      writes.push([s.id, { ...doc, metadata: meta as unknown as M }]);
    }
    for (const id of plan.revive) {
      const doc = docsById.get(id);
      if (!doc) continue;
      const { [SUPERSEDED_BY_METADATA_KEY]: _drop, ...rest } = doc.metadata as Record<
        string,
        unknown
      >;
      writes.push([id, { ...doc, metadata: rest as unknown as M }]);
    }
    if (writes.length > 0) await ds.mset(writes);

    if (this.forgetLedger) {
      for (const s of plan.supersede) await this.setLedgerSuperseded(s.id, s.by);
      for (const id of plan.revive) await this.setLedgerSuperseded(id, undefined);
    }
    return out;
  }

  private async setLedgerSuperseded(id: string, by: string | undefined): Promise<void> {
    if (!this.forgetLedger) return;
    try {
      const row = await this.forgetLedger.get(id);
      if (!row) return;
      const { supersededBy: _old, ...rest } = row;
      await this.forgetLedger.set(id, by === undefined ? rest : { ...rest, supersededBy: by });
    } catch (err) {
      console.warn(`AgentMemory: knowledge supersede (ledger) failed for ${id}:`, err);
    }
  }
}
