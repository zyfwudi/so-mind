import {
  type RecallScope,
  type ExpandRef,
  type AgentRecallOptions,
  type AgentRecalledMemory,
  KIND_SESSION_RAW,
  KIND_PERSONA,
  KIND_PROFILE,
  KIND_PROJECT_DOC,
  KIND_PROJECT_UNDERSTANDING,
  WORKSPACE_METADATA_KEY,
  KIND_LESSON,
} from './types.js';
import { isForgetExempt, readKind, passesTrackFilter, renderKnowledgeEntry } from './helpers.js';
import type { InjectionSettings } from '../injection-settings.js';
import { matchSource, rawAllowed, wantsRawEvidence } from './source-scope.js';
import { AgentMemoryWriter } from './write.js';
import {
  type ConfidenceRerankConfig,
  type ConfidenceSignal,
  type DocumentInterface,
  type ForgettableMemory,
  type MemoryLayer,
  type RagQuery,
  type RecallOptions,
  type RecalledMemory,
  approxTokenLength,
  normalizeQuery,
  preferDerived,
  readSourceIds,
  readTrack,
  diversifyBySource,
} from '@so-memory/mem';
import {
  type HydrateFullOptions,
  type UnifiedMemory,
  hydrateFull,
  hydrateShallow,
} from '../unified.js';
import {
  type AssembleContextOptions,
  type AssembledContext,
  type AssembleExtras,
  assembleContext as assembleContextFn,
  INDEX_ENTRY_METADATA_KEY,
  PINNED_METADATA_KEY,
  renderReference,
} from '../assemble-context.js';
import { joinInjectionParts, renderInjectionParts } from '../render-injection.js';
import type { InjectResult } from '../hooks/claude-code.js';
import { contentFingerprint, type InjectedSeen } from '../hooks/inject-state.js';
import { MULTIVECTOR_PARENT_PREFIX } from '../retrieval.js';
import { type TemporalRouteResult, buildDiffNarrative, temporalRoute } from '../graph-context.js';
import { parseExpandMarkers, renderExpanded } from '../expand-marker.js';
import { isBackendFailure } from '../embedding/degrade.js';
import { type PersonaScope, PERSONA_SCOPE_METADATA_KEY } from '../layered-meta.js';
import { boostWorkspace } from './workspace-boost.js';

/**
 * Mark the whole-injected items pinned. Both the query path and the cold start do this, so the
 * stable block lists them the same way, in the same order, whatever the turn asked.
 */
function pinWhole<M extends Record<string, unknown>>(whole: UnifiedMemory<M>[]): UnifiedMemory<M>[] {
  return whole.map((u) => ({ ...u, metadata: { ...u.metadata, [PINNED_METADATA_KEY]: true } }));
}

/**
 * Project memories (a project's description and its instruction files) belong to one workspace
 * and are meant for that project's sessions. A recall that names no workspace, or another one,
 * must not surface them: FTS would otherwise return one repository's CLAUDE.md to a session in a
 * different repository.
 */
export function visibleInWorkspace(
  u: { kind?: string | undefined; metadata: unknown },
  workspace: string | undefined,
): boolean {
  if (u.kind !== KIND_PROJECT_UNDERSTANDING && u.kind !== KIND_PROJECT_DOC) return true;
  const own = (u.metadata as Record<string, unknown> | undefined)?.[WORKSPACE_METADATA_KEY];
  return workspace !== undefined && own === workspace;
}

export class AgentMemoryRecall<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryWriter<M> {
  /**
   * `layered.remember` with a vectorless retry when the embedding backend is
   * a transport failure. The kernel accepts `enable.vector:false` per call, so
   * the retry writes the parent to FTS/doc stores exactly as the vectorless
   * lane does — the memory still lands, it just has no vector row. Chunk
   * records from an earlier vector-enabled write are left alone (same rule the
   * kernel's own vectorless lane uses), so a later healthy run can refresh
   * them without losing track of their rows.
   */
  /**
   * `layered.recall` with a vectorless retry when the embedding backend is a
   * transport failure. Mirrors `rememberWithDegrade`: recall already gates the
   * vector route on `enable.vector`, so a retry with it off keeps FTS + graph +
   * lesson live. Any explicitly disabled arm in `enable` is preserved.
   */
  /**
   * Feed the confidence rerank what the kernel cannot see. The kernel reads
   * `strength` off doc metadata, but decay writes it to the forget ledger, so by
   * default decayed strength never reached ranking. When the caller enabled
   * `confidence`, resolve signals from the ledger (falling back to the stats
   * store) and exempt memories the forget policy exempts: a knowledge document
   * or external profile is not stale because nobody read it, so only an explicit
   * `supersededBy` may demote it. A caller-supplied `signalOf` / `resolve` wins.
   */
  private withConfidenceSignals<O extends RecallOptions>(options: O): O {
    if (!options.confidence) return options;
    const cfg: ConfidenceRerankConfig = options.confidence === true ? {} : options.confidence;
    const signalOf: ConfidenceRerankConfig['signalOf'] =
      cfg.signalOf ??
      ((doc) => {
        const meta = doc.metadata as Record<string, unknown> | undefined;
        if (!meta || !isForgetExempt({ track: readTrack(meta), metadata: meta })) return undefined;
        // Defined-but-empty stops the kernel falling back to recency from the stats store.
        return meta.supersededBy != null ? { superseded: true } : {};
      });
    const resolve: ConfidenceRerankConfig['resolve'] =
      cfg.resolve ?? ((ids) => this.resolveConfidenceFromLedger(ids));
    return { ...options, confidence: { ...cfg, signalOf, resolve } };
  }

  private async resolveConfidenceFromLedger(
    ids: string[],
  ): Promise<Array<ConfidenceSignal | undefined>> {
    const [rows, stats] = await Promise.all([
      Promise.all(ids.map((id) => (this.forgetLedger ? this.forgetLedger.get(id) : null))),
      this.memory.stats.mget(ids),
    ]);
    const now = Date.now();
    return ids.map((_, i) => {
      const row = rows[i];
      const st = stats[i];
      const sig: ConfidenceSignal = {};
      if (row) {
        sig.strength = row.strength;
        sig.importance = row.importance;
        if (row.supersededBy != null) sig.superseded = true;
      } else if (st?.salience !== undefined) {
        sig.importance = st.salience;
      }
      const lastMs = row ? Date.parse(row.lastAccessedAt) : (st?.lastAccessedAt ?? st?.createdAt);
      if (lastMs !== undefined && Number.isFinite(lastMs)) {
        sig.recencyDays = Math.max(0, (now - lastMs) / 86_400_000);
      }
      return Object.keys(sig).length > 0 ? sig : undefined;
    });
  }

  private async recallWithDegrade(
    q: RagQuery,
    rawOptions: RecallOptions & {
      layers?: MemoryLayer[];
      autoDrillDown?: boolean;
      drillDepth?: number;
    },
  ): Promise<RecalledMemory<M>[]> {
    const options = this.withConfidenceSignals(rawOptions);
    try {
      return await this.layered.recall(q, options);
    } catch (err) {
      if (!this.degradeOnEmbeddingFailure || !isBackendFailure(err)) throw err;
      // HyDE embeds a generated answer, so it needs the same arm that just
      // failed; drop it with the vector route or the retry would fail again.
      return await this.layered.recall(q, {
        ...options,
        hyde: false,
        enable: { ...options.enable, vector: false },
      });
    }
  }

  async recall(query: string, options: AgentRecallOptions = {}): Promise<AgentRecalledMemory<M>[]> {
    const {
      layers = [],
      autoDrillDown = false,
      drillDepth = 1,
      scope = 'agent',
      sessionId,
      taskId,
      perSourceMax,
      excludeRaw = true,
      preferDerived: preferDerivedOn = true,
      tracks,
      sourceTypes,
      workspace,
      workspaceBoost,
      ...recallOpts
    } = options;

    // Session scope needs a sessionId to isolate against; without one, degrade
    // to agent scope rather than silently returning cross-session results.
    let effectiveScope = scope;
    if (scope === 'session' && !sessionId) {
      console.warn(
        'AgentMemory: recall scope="session" without sessionId — falling back to "agent"',
      );
      effectiveScope = 'agent';
    }

    const targetK = recallOpts.k; // may be undefined → kernel uses its own default

    // Isolation is a pure post-filter. We deliberately do NOT push a
    // `filter: {agentId}` into the kernel query: `matchesFilter` is strict
    // equality, so it would drop untagged (shared) docs at retrieval before
    // `passesScope` could let them through — and the fts/graph/lesson routes
    // ignore filters anyway, so a down-push can't guarantee isolation. Instead
    // we over-fetch so the post-filter still yields ~targetK results.
    const OVERFETCH = 10;
    const OVERFETCH_MIN = 100;
    const fetchK =
      effectiveScope === 'none'
        ? targetK
        : targetK !== undefined
          ? Math.max(targetK * OVERFETCH, OVERFETCH_MIN)
          : OVERFETCH_MIN;

    const q: RagQuery = {
      ...normalizeQuery(query),
      ...(fetchK !== undefined ? { k: fetchK } : {}),
      ...this.principalsClause(effectiveScope, sessionId, taskId),
    };

    // `layers` is forwarded only as a debug switch; the kernel applies it to
    // the episodic track alone and admits knowledge unconditionally. Keep
    // autoDrillDown off so scope isolation happens before any drill-down cost.
    const recalled = await this.recallWithDegrade(q, {
      ...recallOpts,
      layers,
      autoDrillDown: false,
      ...(fetchK !== undefined ? { k: fetchK } : {}),
    });

    // Project each hit to UnifiedMemory (zero IO) so scope isolation reads the
    // promoted first-class fields rather than re-deriving from metadata. Keep
    // the originating hit paired so we can return the AgentRecalledMemory shape.
    const projected = recalled.map((h) => ({
      hit: h,
      unified: hydrateShallow<M>(h.doc, h),
    }));

    const trackFiltered = projected.filter((p) =>
      passesTrackFilter(p.unified, {
        ...(tracks ? { tracks } : {}),
        ...(sourceTypes ? { sourceTypes } : {}),
      }),
    );

    // Post-filter by scope (correctness). Untagged memories are treated as
    // shared and always pass.
    const scoped =
      effectiveScope === 'none'
        ? trackFiltered
        : trackFiltered.filter((p) =>
            this.passesScope(p.unified, effectiveScope, sessionId, taskId),
          );
    // Exclude the session-raw short-term buffer unless explicitly asked for.
    // Runs after scope so the two filters compose cleanly.
    const here = workspace ?? this.workspace;
    const visible = (excludeRaw
      ? scoped.filter((p) => p.unified.kind !== KIND_SESSION_RAW)
      : scoped
    ).filter((p) => visibleInWorkspace(p.unified, here));
    // Derived-over-raw suppression runs on what the caller may already see, so a
    // hit is never removed on account of one they could not read. The freed
    // slots are refilled from the over-fetched tail by the slice below.
    const { hits: derivedHits } = preferDerived(
      visible.map((p) => p.hit),
      { enabled: preferDerivedOn, ...(targetK !== undefined ? { k: targetK } : {}) },
    );
    // Favour the current workspace's beliefs (no filtering); a no-op without `workspace`.
    const scopedHits = boostWorkspace(
      derivedHits,
      { workspace, factor: workspaceBoost },
      {
        meta: (h) => h.doc.metadata as Record<string, unknown>,
        score: (h) => h.score,
        withScore: (h, score, factor) => ({ ...h, score, workspaceBoost: factor }),
      },
    );

    // Session diversification (optional): cap per-session before truncation so
    // one chatty session can't monopolize the top-k. Backfill to targetK when
    // set. Operates on the hits (they carry doc.metadata).
    const diversified =
      perSourceMax !== undefined
        ? diversifyBySource(scopedHits, { perSourceMax, k: targetK })
        : scopedHits;

    // Truncate to the caller's k only when one was given; otherwise return the
    // full filtered set (matching prior no-k behavior).
    const filtered = targetK !== undefined ? diversified.slice(0, targetK) : diversified;

    if (!autoDrillDown) return filtered;

    return Promise.all(
      filtered.map(async (h) => {
        const raw = await this.layered.drillDown(h, { maxDepth: drillDepth });
        // Evidence is read by id, so it needs its own ACL pass: a visible L1 may
        // point at another owner's private L0. If every pointer is denied the
        // original hit is kept as-is (no existence side channel).
        const evidence = await this.filterReadable(raw, { scope, sessionId, taskId });
        return evidence.length > 0 ? { ...h, evidence } : h;
      }),
    );
  }

  /**
   * Same recall pipeline as `recall`, but returns fully-hydrated
   * `UnifiedMemory[]` — stats + retention aggregated per surviving result. Kept
   * separate so the default `recall` return type never forks; callers who want
   * the rich object opt in here.
   */
  async recallUnified(
    query: string,
    options: AgentRecallOptions & HydrateFullOptions = {},
  ): Promise<UnifiedMemory<M>[]> {
    const { withRelations, now, ...recallOptions } = options;
    const {
      layers = [],
      scope = 'agent',
      sessionId,
      taskId,
      perSourceMax,
      excludeRaw = true,
      preferDerived: preferDerivedOn = true,
      tracks,
      sourceTypes,
      workspace,
      workspaceBoost,
      sources,
      ...recallOpts
    } = recallOptions;
    // Source scoping narrows a pool that is cut to k later, so it needs a deeper pool than the
    // default, and a project's raw evidence is only there if both raw filters are off.
    const sourceScope = sources && sources.length > 0 ? sources : undefined;
    const rawWanted = sourceScope ? wantsRawEvidence(sourceScope) : false;

    let effectiveScope = scope;
    if (scope === 'session' && !sessionId) {
      console.warn(
        'AgentMemory: recallUnified scope="session" without sessionId — falling back to "agent"',
      );
      effectiveScope = 'agent';
    }

    const targetK = recallOpts.k;
    const OVERFETCH = 10;
    // A source list throws away most of the pool, so it starts from a deeper one.
    const OVERFETCH_MIN = sourceScope ? 400 : 100;
    const fetchK =
      effectiveScope === 'none'
        ? targetK
        : targetK !== undefined
          ? Math.max(targetK * OVERFETCH, OVERFETCH_MIN)
          : OVERFETCH_MIN;

    const q: RagQuery = {
      ...normalizeQuery(query),
      ...(fetchK !== undefined ? { k: fetchK } : {}),
      ...this.principalsClause(effectiveScope, sessionId, taskId),
    };

    // `layers` is a debug switch only (see `recall`).
    const recalled = await this.recallWithDegrade(q, {
      ...recallOpts,
      layers,
      autoDrillDown: false,
      ...(fetchK !== undefined ? { k: fetchK } : {}),
    });

    const projected = recalled
      .map((h) => hydrateShallow<M>(h.doc, h))
      .filter((u) =>
        passesTrackFilter(u, {
          ...(tracks ? { tracks } : {}),
          ...(sourceTypes ? { sourceTypes } : {}),
        }),
      );
    const scoped =
      effectiveScope === 'none'
        ? projected
        : projected.filter((u) => this.passesScope(u, effectiveScope, sessionId, taskId));
    const here = workspace ?? this.workspace;
    // Raw session text stays hidden unless a source names L0 for that project.
    const rawKept = (u: (typeof scoped)[number]) =>
      u.kind !== KIND_SESSION_RAW || (rawWanted && sourceScope !== undefined && rawAllowed(u, sourceScope));
    const afterRaw = (excludeRaw ? scoped.filter(rawKept) : scoped)
      // A project's description or files are hidden from other projects, unless a source names
      // that very project: asking for it by name is the point of the read chain.
      .filter(
        (u) =>
          visibleInWorkspace(u, here) ||
          (sourceScope !== undefined && matchSource(u, sourceScope) !== undefined),
      )
      .filter((u) => !sourceScope || matchSource(u, sourceScope) !== undefined);
    // Same derived-over-raw step as `recall`, on the recalled hits behind each
    // unified view (they carry the doc metadata the kernel function reads).
    const hitById = new Map(recalled.map((h) => [h.id, h] as const));
    const keptIds = new Set(
      preferDerived(
        afterRaw.map((u) => hitById.get(u.id)).filter((h): h is NonNullable<typeof h> => !!h),
        { enabled: preferDerivedOn, ...(targetK !== undefined ? { k: targetK } : {}) },
      ).hits.map((h) => h.id),
    );
    const kept = afterRaw.filter((u) => keptIds.has(u.id) || !hitById.has(u.id));
    // Favour the current workspace's beliefs (no filtering); a no-op without `workspace`.
    const visible = boostWorkspace(
      kept,
      { workspace, factor: workspaceBoost },
      {
        meta: (u) => u.metadata as Record<string, unknown>,
        score: (u) => u.score ?? 0,
        withScore: (u, score, factor) => ({ ...u, score, workspaceBoost: factor }),
      },
    );
    // Diversify on the UnifiedMemory's promoted sessionId (wrap to the
    // metadata shape diversifyBySource reads).
    const diversified =
      perSourceMax !== undefined
        ? diversifyBySource(
            visible.map((u) => ({ u, doc: { metadata: u.metadata } })),
            { perSourceMax, k: targetK },
          ).map((w) => w.u)
        : visible;
    const survivors = targetK !== undefined ? diversified.slice(0, targetK) : diversified;

    return Promise.all(
      survivors.map((u) => hydrateFull<M>(u, this.hydrateDeps(), { withRelations, now })),
    );
  }

  /** ACL post-filter over recall hits (used for drill-down evidence). */
  private async filterReadable<H extends { id: string; doc: DocumentInterface<M> }>(
    hits: H[],
    ctx: { scope: RecallScope; sessionId?: string; taskId?: string },
  ): Promise<H[]> {
    return hits.filter((h) =>
      this.passesScope(hydrateShallow<M>(h.doc), ctx.scope, ctx.sessionId, ctx.taskId),
    );
  }

  /**
   * Resolve a drill-down request into full-body memories (P3 progressive
   * disclosure — the read side of `renderReference` / `<<expand:…>>`). Every
   * branch reuses an existing capability, so this adds no kernel surface:
   *
   *   - `{ id }`                                    → `get` one memory in full.
   *   - `{ sourceIds }`                             → `mget` + shallow-hydrate a
   *                                                   batch (the ids an index
   *                                                   item points back at).
   *   - `{ query, track: 'knowledge' }`             → knowledge-track recall for
   *                                                   the full chunk(s) behind a
   *                                                   directory entry.
   *   - `{ id, track: 'episodic', toLayer: 'L0' }`  → drill the episodic hit
   *                                                   down to its raw L0 evidence
   *                                                   via the kernel's pointer-walk.
   *
   * Returns [] for a miss (unknown id / no drill-down evidence) rather than
   * throwing, so a stale marker in model output degrades to "nothing injected".
   */
  async expandReference(ref: ExpandRef): Promise<UnifiedMemory<M>[]> {
    // Episodic drill-down: walk the hit down to its L0 sources. Checked before
    // the plain `{id}` branch since it also carries an id.
    if ('track' in ref && ref.track === 'episodic') {
      const doc = await this.memory.docStore.get(ref.id);
      if (!doc) return [];
      // The seed must itself be readable, otherwise drilling from it would walk
      // a denied memory's pointers.
      if (
        !this.passesScope(
          hydrateShallow<M>(doc, { id: ref.id, score: 1, source: 'expand' }),
          'agent',
          undefined,
        )
      )
        return [];
      const evidence = await this.layered.drillDown(
        // drillDown reads only id / doc.metadata / score; tokenCount + sourceDocIds
        // are required by the type but unused on the seed hit.
        { id: ref.id, doc, score: 1, source: 'expand', tokenCount: 0, sourceDocIds: [] },
        { maxDepth: 1 },
      );
      // Keep only the target layer (L0 raw), projected to the unified shape,
      // and only what this caller may read.
      return evidence
        .map((h) => hydrateShallow<M>(h.doc, h))
        .filter((u) => u.layer === ref.toLayer && this.passesScope(u, 'agent', undefined));
    }

    // Knowledge-track recall: the full chunk(s) behind a directory entry.
    if ('track' in ref && ref.track === 'knowledge') {
      return this.recallUnified(ref.query, { tracks: ['knowledge'], layers: [] });
    }

    // A batch of ids an index item points back at.
    if ('sourceIds' in ref) {
      const docs = await this.readableByIds(ref.sourceIds, { scope: 'agent' });
      return docs.map((d) => hydrateShallow<M>(d, { id: d.id ?? '', score: 1, source: 'expand' }));
    }

    // A single memory in full.
    const one = await this.get(ref.id);
    return one ? [one] : [];
  }

  /**
   * End-to-end progressive-disclosure expansion for a shell (P3): scan a block
   * of model output for `<<expand:…>>` markers, resolve each to full bodies, and
   * render one injection block. Returns undefined when the text has no markers
   * or none resolved to anything — so a shell can inject only when there's
   * something to add. Both shells (proxy post-response, Claude Code hook) call
   * this rather than re-wiring parse → expandReference → render themselves.
   */
  async expandFromText(text: string): Promise<string | undefined> {
    const requests = parseExpandMarkers(text);
    if (requests.length === 0) return undefined;
    const results = await Promise.all(
      requests.map(async (r) => ({
        marker: r.marker,
        memories: await this.expandReference(r.ref),
      })),
    );
    const rendered = renderExpanded<M>(results);
    return rendered.length > 0 ? rendered : undefined;
  }

  /**
   * Assemble a token-budgeted working context for injection (§4.4). Wires the
   * assembler's data sources — relevance recall / cold-start pool / lessons —
   * to this agent's stores, then delegates the pure packing to
   * `assembleContext`. Pass `extras` (diff / codeImpact) from graph orchestration.
   * `recallOptions` is forwarded to the relevance-recall arm (e.g.
   * `enable:{fts:false}` to silence an arm that *is* available). The vectorless
   * lane needs no gating — with no embedder the kernel drops the arm itself.
   */
  async assembleContext(
    opts: AssembleContextOptions,
    extras?: AssembleExtras,
    recallOptions?: AgentRecallOptions,
  ): Promise<AssembledContext<M>> {
    const workspace = recallOptions?.workspace ?? this.workspace;
    return assembleContextFn<M>(
      {
        // With a query the whole-text items go in first and pinned, so they sit in the stable
        // prefix and survive a small budget; what the query found follows. An item the query also
        // found is kept once, in its whole form.
        recallUnified: async (query) => {
          const [whole, found] = await Promise.all([
            this.injectedWhole(workspace),
            this.recallUnified(query, recallOptions),
          ]);
          const wholeIds = new Set(whole.map((u) => u.id));
          return [...pinWhole(whole), ...found.filter((u) => !wholeIds.has(u.id))];
        },
        wholeUnified: async () => pinWhole(await this.injectedWhole(workspace)),
        recentUnified: () => this.coldStartPool(workspace),
        ...(extras ? { extras } : {}),
      },
      opts,
    );
  }

  /**
   * Assemble + render a working context as one injection string (§inject). The
   * unified injection entry point both shells consume: `assembleContext` for
   * token-budgeted, explainable packing → `renderInjectionParts` for the
   * stable/dynamic layering → joined into one blob. Returns `{ context }`
   * (undefined when nothing to inject). The short-term session buffer is
   * INCLUDED here (recall runs with `excludeRaw: false`) — re-injecting the
   * live buffer is the core value of short-term memory within a session.
   * The proxy uses `assembleContext` + its own `renderInjection` directly so it
   * can keep dynamic recall out of the cache-hot prefix; this method is for
   * shells that inject a single string (Claude Code `additionalContext`).
   */
  async inject(opts: {
    query?: string;
    tokenBudget: number;
    sessionId?: string;
    /**
     * Gate retrieval streams (forwarded to recall's `enable`). Not needed for
     * the vectorless lane — with no embedder the kernel drops the vector arm
     * itself. Use this to silence an arm that *is* available.
     */
    enable?: RecallOptions['enable'];
    /** Current workspace: its beliefs rank higher in the injected recall. */
    workspace?: string;
    /**
     * What this session was already handed (id → content fingerprint). A memory whose content is
     * unchanged is not injected again; the returned `seen` is this map plus what was injected now.
     */
    seen?: InjectedSeen;
    /** How an index line tells the model to fetch its body. Default: the `<<expand:id>>` marker. */
    expandHint?: (id: string) => string;
  }): Promise<InjectResult> {
    const recallOptions: AgentRecallOptions = {
      ...((opts.workspace ?? this.workspace)
        ? { workspace: (opts.workspace ?? this.workspace) as string }
        : {}),
      // Re-injecting the live L0 session buffer is the point — don't restrict to
      // the distilled L1/L2 layers. But the buffer only belongs to ITS session:
      // without a sessionId the scope degrades to `agent`, which would surface
      // every session's raw, so keep it excluded then.
      layers: [],
      excludeRaw: !opts.sessionId,
      ...(opts.enable ? { enable: opts.enable } : {}),
      ...(opts.sessionId ? { scope: 'session', sessionId: opts.sessionId } : {}),
    };
    const prior = opts.seen;
    const assembled = await this.assembleContext(
      {
        ...(opts.query ? { query: opts.query } : {}),
        tokenBudget: opts.tokenBudget,
        ...(prior
          ? { skip: (u) => prior[u.id] === contentFingerprint(u.content) }
          : {}),
      },
      undefined,
      recallOptions,
    );
    const context = joinInjectionParts(
      renderInjectionParts(assembled, opts.expandHint ? { expandHint: opts.expandHint } : {}),
    );
    const seen: InjectedSeen | undefined = prior
      ? {
          ...prior,
          // What was packed is the reference form for a degraded item, so fingerprint that: the
          // full body is injected again if the item later fits whole.
          ...Object.fromEntries(assembled.items.map((u) => [u.id, contentFingerprint(u.content)])),
        }
      : undefined;
    return {
      ...(context !== undefined ? { context } : {}),
      ...(seen ? { seen } : {}),
    };
  }

  /**
   * Cold-start pool (P0): the working set to inject when there's no query. NOT
   * the old "every live memory" dump — that enumerated the whole ledger and
   * full-hydrated + packed L0/L1 raw evidence, wasting tokens and recomputing
   * every turn. Instead it returns only the durable, index-shaped set:
   *
   *   1. the canonical persona, **full text** (highest-value stable context);
   *   2. every other live L2 (own + untagged, not superseded) as an **index
   *      item** — pre-rendered to its reference form (`[ref:id] summary`) and
   *      flagged `degraded`, so greedy packing charges only the summary's tokens
   *      and the body is reached on demand via drill-down;
   *   3. knowledge-directory entries (title + summary + id, never body) — an
   *      index item per live knowledge document; the body is pulled on demand.
   *
   * Raw L0/L1 evidence is deliberately excluded — it's reached through recall
   * (with a query) or drill-down, never bulk-injected at cold start. Requires a
   * forget ledger (the only enumerable store); returns [] without one.
   */
  /**
   * What is injected whole, with or without a query: the canonical persona, any pinned profile
   * the person wrote, and the description of the current project. Another project's description
   * never enters, and neither do the instruction files (the host reads those itself). Shared by
   * the cold start and by the panel's injection preview, so the two cannot drift apart.
   */
  async injectedWhole(
    workspace?: string,
    policy?: InjectionSettings,
  ): Promise<UnifiedMemory<M>[]> {
    if (!this.forgetLedger) return [];
    return (await this.wholeFrom(await this.forgetLedger.list(), workspace, policy)).items;
  }

  /**
   * The persona and pinned profiles follow `persona`, the current project's description follows
   * `project`. Whatever is set to `recall` is left out here and found by the query like any other
   * memory. `personaId` and `profileIds` are still reported when the persona is not injected, so
   * the cold start does not list them a second time as index items.
   */
  private async wholeFrom(
    rows: ForgettableMemory[],
    workspace?: string,
    override?: InjectionSettings,
  ): Promise<{ items: UnifiedMemory<M>[]; personaId?: string; profileIds: Set<string> }> {
    // An explicit policy is for trying a setting out (the panel's chain preview); it is never saved.
    const policy = override ?? this.injectionPolicy?.() ?? { persona: 'inject', project: 'inject' };
    const { canonical } = await this.scanPersonaState(rows);
    const items: UnifiedMemory<M>[] = [];
    const personaId = canonical?.id;
    if (personaId && policy.persona === 'inject') {
      const persona = await this.get(personaId);
      if (persona) items.push(persona);
    }

    if (workspace && policy.project === 'inject') {
      const proj = await this.get(this.projectUnderstandingId(workspace));
      if (proj && proj.kind === KIND_PROJECT_UNDERSTANDING) items.push(proj);
    }

    // A user-supplied profile is injected whole, like the persona: it is short,
    // authoritative, and the model cannot reconstruct it by drilling down.
    const profileRows = rows.filter(
      (r) =>
        !r.deleted &&
        r.layer === 'L2' &&
        r.supersededBy == null &&
        r.id !== personaId &&
        r.pinned === true,
    );
    const profiles = await Promise.all(profileRows.map((r) => this.get(r.id)));
    const profileIds = new Set<string>();
    for (const u of profiles) {
      if (u && u.kind === KIND_PROFILE) {
        if (policy.persona === 'inject') items.push(u);
        profileIds.add(u.id);
      }
    }
    return { items, ...(personaId ? { personaId } : {}), profileIds };
  }

  private async coldStartPool(workspace?: string): Promise<UnifiedMemory<M>[]> {
    if (!this.forgetLedger) return [];
    const rows = await this.forgetLedger.list();
    const whole = await this.wholeFrom(rows, workspace);
    const out: UnifiedMemory<M>[] = pinWhole(whole.items);
    const { personaId, profileIds } = whole;

    // Other live L2 → index items. Own + untagged only, not superseded, and not
    // the canonical persona we already added in full.
    const l2Rows = rows.filter(
      (r) => !r.deleted && r.layer === 'L2' && r.supersededBy == null && r.id !== personaId,
    );
    // `get` already applies the ACL, so team/restricted/task grants are honoured
    // here instead of the old owner-only comparison.
    const l2 = await Promise.all(
      l2Rows.filter((r) => !profileIds.has(r.id)).map((r) => this.get(r.id)),
    );
    for (const u of l2) {
      // A lesson is only useful when the query matches it; never bulk-inject.
      if (!u || u.kind === KIND_LESSON) continue;
      // Project memories are injected above for the current project only, never as index items.
      if (u.kind === KIND_PROJECT_UNDERSTANDING || u.kind === KIND_PROJECT_DOC) continue;
      // Pre-render to the deterministic reference form so packing occupies only
      // summary tokens; drill-down recovers the body via sourceIds / id.
      out.push({
        ...u,
        content: renderReference(u as UnifiedMemory<Record<string, unknown>>),
        metadata: { ...u.metadata, [INDEX_ENTRY_METADATA_KEY]: true },
        degraded: true,
        ref: { fullTokens: approxTokenLength(u.content), sourceIds: u.sourceIds },
      });
    }
    // 3. Knowledge-directory entries: injected knowledge is title + summary +
    //    id (never the body). Knowledge parents are MultiVector docs (id prefix
    //    `par_`), so pre-filter ledger rows by that prefix — zero IO — before
    //    the get() that confirms the knowledge track. Rendered as a degraded
    //    index item: packing charges only the title+summary; the model pulls the
    //    body on demand via `<<expand:id>>`.
    const knowledgeCandidates = rows.filter(
      (r) => !r.deleted && r.id.startsWith(MULTIVECTOR_PARENT_PREFIX) && r.supersededBy == null,
    );
    const knowledge = await Promise.all(knowledgeCandidates.map((r) => this.get(r.id)));
    for (const u of knowledge) {
      if (!u || u.track !== 'knowledge') continue;
      out.push({
        ...u,
        content: renderKnowledgeEntry(u as UnifiedMemory<Record<string, unknown>>),
        metadata: { ...u.metadata, [INDEX_ENTRY_METADATA_KEY]: true },
        degraded: true,
        ref: { fullTokens: approxTokenLength(u.content), sourceIds: u.sourceIds },
      });
    }
    return out;
  }

  /**
   * Scan ledger rows for this agent's persona state in one pass, resolving the
   * doc-store metadata each L2 needs (kind / owner / sourceIds — the ledger row
   * doesn't carry them). Returns:
   *   - `canonical`   : the live persona (own L2, kind `persona`, not deleted,
   *                     not superseded); newest wins if more than one lingers.
   *   - `foldedL1Ids` : every L1 id already folded into ANY of this agent's
   *                     personas (live or superseded) — the cursor for "which
   *                     episodes are new". Set membership, so it's robust to
   *                     same-ms ledger timestamps and out-of-order arrival.
   */
  protected async scanPersonaState(
    rows: ForgettableMemory[],
    scope: PersonaScope = 'user',
  ): Promise<{ canonical: ForgettableMemory | undefined; foldedL1Ids: Set<string> }> {
    const l2Rows = rows.filter((r) => !r.deleted && r.layer === 'L2');
    // Newest first so the first live match is the current canonical.
    l2Rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

    const foldedL1Ids = new Set<string>();
    let canonical: ForgettableMemory | undefined;
    for (const r of l2Rows) {
      const doc = await this.memory.docStore.get(r.id);
      const meta = doc?.metadata as Record<string, unknown> | undefined;
      if (readKind(meta) !== KIND_PERSONA) continue;
      if (
        !doc ||
        !this.passesScope(
          hydrateShallow<M>(doc, { id: r.id, score: 1, source: 'persona' }),
          'agent',
          undefined,
        )
      ) {
        continue;
      }
      for (const id of readSourceIds(meta)) foldedL1Ids.add(id);
      // Canonical key is (agentId, scope): a `user` and an `agent` persona live
      // side by side and never supersede each other. A persona written before
      // scopes existed reads as `user`.
      const personaScope = meta?.[PERSONA_SCOPE_METADATA_KEY] === 'agent' ? 'agent' : 'user';
      if (!canonical && r.supersededBy == null && personaScope === scope) canonical = r;
    }
    return { canonical, foldedL1Ids };
  }

  /**
   * Route a query to the bi-temporal graph when it carries time intent (§4.3).
   * The rule expander mines the query for a time range; if found, we return the
   * entity's relationship state AS OF that window rather than the current one,
   * so historical questions aren't answered with today's beliefs. Requires a
   * graph store.
   */
  async temporalRecall(
    entityName: string,
    query: string,
    opts: { now?: number; includeHistory?: boolean } = {},
  ): Promise<TemporalRouteResult> {
    return temporalRoute(this.requireGraph(), {
      entityName,
      query,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
      ...(opts.includeHistory ? { includeHistory: true } : {}),
    });
  }

  /**
   * Build the `AssembleExtras` (diff narrative) that `assembleContext` has an
   * injection slot for. Optional and omitted when the graph is absent or yields
   * nothing.
   */
  async buildAssembleExtras(input: {
    diffEntity?: { name: string; from?: string; to?: string };
  }): Promise<AssembleExtras> {
    const extras: AssembleExtras = {};
    if (input.diffEntity && this.graph) {
      const diff = await buildDiffNarrative(this.graph, {
        entityName: input.diffEntity.name,
        ...(input.diffEntity.from ? { from: input.diffEntity.from } : {}),
        ...(input.diffEntity.to ? { to: input.diffEntity.to } : {}),
      });
      if (diff) extras.diffNarrative = diff;
    }
    return extras;
  }
}
