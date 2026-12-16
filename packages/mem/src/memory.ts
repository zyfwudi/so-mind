import { rrfFuse } from './hybrid/fusion.js';
import type { FusionOptions, HybridResult } from './hybrid/types.js';
import type { AdaptiveWeightOptions } from './hybrid/adaptive-weight.js';
import type { ConfidenceSignal } from './hybrid/confidence-rerank.js';
import type { ConsistencyVoteOptions, VoteVerdict } from './hybrid/consistency-vote.js';
import { RECOMMENDED_FUSION_WEIGHTS } from './hybrid/presets.js';
import { externalFtsStream } from './hybrid/streams/external-fts.js';
import { graphExpandStream } from './hybrid/streams/graph-expand.js';
import { lessonRecallStream } from './hybrid/streams/lesson-recall.js';
import { nodeFtsStream } from './hybrid/streams/node-fts.js';
import type { GraphStore } from './graph/index.js';
import { graphConflictsForSources } from './graph/retrieval.js';
import { heuristicVerdict } from './forget/index.js';
import type { LessonStore } from './lesson/index.js';
import type { SearchIndex, SearchOptions } from './search/index.js';
import { recordAudit } from './shared/audit.js';
import { sha256Fingerprint } from './shared/fingerprint.js';
import { Document } from './rag/documents/document.js';
import { approxTokenLength } from './rag/documents/tokens.js';
import { readSourceIds } from './layers.js';
import type { TextSplitter } from './rag/documents/splitter.js';
import type { Embedder } from './rag/embeddings/types.js';
import type { RecordManager } from './rag/indexing/record-manager.js';
import type { IndexOptions } from './rag/indexing/types.js';
import { index as runIndex } from './rag/indexing/index-fn.js';
import type { Reranker } from './rag/rerank/types.js';
import {
  ConsistencyVotingRetriever,
  ContextualCompressionRetriever,
  GraphExpandedRetriever,
  HydeRetriever,
  InMemoryDocStore,
  InMemoryMemoryStatsStore,
  MemoryRankerRetriever,
  MultiQueryRetriever,
  QueryRouterRetriever,
  VectorRetriever,
  layerAwareRule,
  ruleExpander,
  extractEntityTokens,
  type DocStore,
  type HypotheticalAnswerGenerator,
  type RuleExpanderOptions,
  type LayerAwareRuleOptions,
  type MemoryRankerWeights,
  type MemoryStatsStore,
  type RetrievedDocument,
  type RetrievalExplain,
  type Retriever,
  type Route,
  type RouteRule,
  type ConfidenceRerankConfig,
} from './rag/retriever/index.js';
import { GRAPH_STUB_METADATA_KEY } from './rag/retriever/graph-expanded-base.js';
import { vectorStream } from './rag/streams/vector-stream.js';
import type { DocumentInput, DocumentInterface, QueryInput, RagQuery } from './rag/types.js';
import { normalizeQuery } from './rag/types.js';
import type { VectorStore } from './rag/vectorstore/types.js';
import { openMemoryStore, type MemoryStore, type MemoryStoreOptions } from './storage/index.js';

/**
 * A stream label lets us report *which* subsystem contributed a hit.
 * Kept as a plain string so downstream code stays permissive.
 */
export type StreamKind = 'vector' | 'fts' | 'graph_fts' | 'graph_expand' | 'lesson';

/**
 * Text-level adapter over the kernel's `heuristicVerdict` — the default
 * contradiction verdict for consistency voting. Kept here (not in the hybrid
 * layer) so `hybrid/consistency-vote.ts` stays free of any forget import;
 * memory.ts is the top-level facade and already depends on forget.
 */
function defaultVerdictText(a: string, b: string): 'duplicate' | 'contradiction' | 'unrelated' {
  return heuristicVerdict(a, b).label;
}

export interface MemoryOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * Vector store + embedder. Optional, but all-or-nothing: supply both to run
   * the vector arm, or neither for the vectorless lane (fts + graph + lesson
   * only). Omitting them makes the arm absent at both ends — `remember` skips
   * embedding and `recall` drops the route — so callers never have to remember
   * `enable:{vector:false}`, and no placeholder embedder has to exist to
   * satisfy a dimension check.
   */
  vectorStore?: VectorStore<M>;
  embedder?: Embedder;

  /**
   * Application-level FTS index used for keyword recall. Optional; when
   * omitted the FTS route in the router is disabled and only vector /
   * graph / lesson flow.
   */
  fts?: SearchIndex<DocumentInterface<M>>;
  /** Structured knowledge graph. Enables graph_fts + graph_expand routes. */
  graph?: GraphStore;
  /** Curated lesson store. Enables the lesson route. */
  lessons?: LessonStore;

  /** Parent-document / metadata sidecar. Provided if omitted. */
  docStore?: DocStore<M>;
  /**
   * Persistent tracker of recency / frequency / salience. Provided
   * (in-memory) if omitted.
   */
  stats?: MemoryStatsStore;
  /**
   * Enables idempotent re-remember via mem's `index()` cleanup modes.
   * When absent, `remember` performs a straight upsert.
   */
  recordManager?: RecordManager;

  /** Optional splitter run inside `remember` to chunk long content. */
  splitter?: TextSplitter;
  /** Post-ranker (LLM judge / threshold pipeline). */
  reranker?: Reranker<M>;
  /** Enables HyDE — user supplies the LLM callback. */
  hydeGenerator?: HypotheticalAnswerGenerator;

  /** Weights for the final memory ranker. */
  rankerWeights?: MemoryRankerWeights;
  /** Half-life for the recency term. Default 168h (1 week). */
  halfLifeHours?: number;

  /** Overrides for the router's fetch depth. */
  perRouteK?: number;
  /** Number of results returned to the caller by default. */
  k?: number;
  /** RRF k / weights / etc. */
  fusion?: FusionOptions;
  /**
   * Damp graph expansion through entities that back many memories:
   * score × 1/(1+p·(n-1)²) for an end node with n sources. Default 0 (off).
   */
  graphHubPenalty?: number;
  /**
   * Minimum cosine similarity for a document to count as a vector-route hit.
   * Below this it is dropped rather than ranked. Default `undefined` (keep all
   * k candidates). Set a small positive value (e.g. 0.05) to stop
   * zero-overlap documents — cosine 0 against the query — from filling the
   * vector stream on insertion order and diluting fusion downstream.
   */
  vectorMinScore?: number;

  /** Sourced-from key used for record manager + graph seed hydration. */
  sourceIdKey?: string;
  /** Clock override for tests. */
  now?: () => number;
}

export interface RememberInput<M extends Record<string, unknown> = Record<string, unknown>> {
  id?: string;
  content: string;
  metadata?: M;
  /** Salience prior (0..1). Higher = more likely to surface in recall. */
  salience?: number;
  /**
   * Evidence pointers. Merged into `metadata.sourceIds` by `remember` so the
   * provenance chain exists for every caller, not only `LayeredMemory`.
   */
  sourceIds?: string[];
  /** Idempotency / cleanup mode passthrough to `index()`. */
  indexOptions?: IndexOptions;
  /**
   * Per-call arm override, mirroring `RecallOptions.enable`. `vector: false`
   * skips splitting + embedding and writes the parent to FTS/doc stores only,
   * leaving any existing vector rows untouched. The upper layer uses it to
   * retry a write vectorless when the embedding backend is unreachable — the
   * same way recall already drops the vector route. Omit to keep the arm on.
   */
  enable?: Partial<Record<StreamKind, boolean>>;
}

export interface RememberResult {
  id: string;
  chunkIds: string[];
}

/**
 * Public config for query-side consistency voting (see `RecallOptions.consistency`).
 * Extends the pure vote options with an optional custom `verdict`; when omitted
 * the kernel's `defaultVerdict` heuristic is used.
 */
export interface ConsistencyVotingConfig extends ConsistencyVoteOptions {
  /** Custom pairwise contradiction verdict. Defaults to the kernel heuristic. */
  verdict?: VoteVerdict;
}

export interface RecallOptions {
  /** Overrides the memory instance default k. */
  k?: number;
  /** Per-route fetch. */
  perRouteK?: number;
  /** Override which streams participate. */
  enable?: Partial<Record<StreamKind, boolean>>;
  /** Per-route weight overrides. */
  weights?: Partial<Record<StreamKind, number>>;
  /**
   * Skip access-count / lastAccessedAt updates. Useful for read-only
   * inspection endpoints so exploration doesn't distort ranking signals.
   */
  readOnly?: boolean;
  /** Enable HyDE for this recall (requires `hydeGenerator` at construction). */
  hyde?: boolean;
  /**
   * Zero-cost rule-based query expansion (synonyms + entity surfacing + time
   * specification). Off by default so recall stays byte-for-byte identical to
   * before. When enabled, wraps the router in a `MultiQueryRetriever` driven by
   * the pure `ruleExpander` — no LLM, no IO. Pass an options object to override
   * the synonym map or variant cap; `true` uses the built-in defaults.
   *
   * LLM semantic rewrite is a separate, agent-side concern (see `hyde`); the
   * kernel only ships the pure-rules expander.
   */
  ruleExpand?: boolean | RuleExpanderOptions;
  /**
   * Post-processing of chunk hits:
   *   - `'parent'` (default): if the corpus was chunked, dedupe by
   *     sourceId and replace each hit's `doc` with the parent doc from
   *     docStore. Highest-scoring chunk per parent wins.
   *   - `'chunk-with-parent'`: keep the chunk as `doc` but attach the
   *     parent to `parentDoc` — lets the caller show both the matching
   *     fragment and the full context.
   *   - `'none'`: return the raw hits — for a chunked source, the chunk that
   *     ranked best (fusion already keeps one hit per source), without
   *     loading the parent.
   *
   * When splitter was not configured at construction time, parents ARE
   * chunks, so all three modes converge on the same result.
   */
  expand?: 'none' | 'parent' | 'chunk-with-parent';
  /**
   * Layer-aware routing. Off by default — recall behaves exactly as before.
   *   - `'default'`: apply the built-in `layerAwareRule` with default weights.
   *   - a `RouteRule`: apply a caller-supplied rule instead.
   *   - `false` / omitted: no layer weighting.
   * See `layerAwareRule` in `rag/retriever/query-router.ts` for the weights.
   */
  layerRule?: 'default' | false | RouteRule;
  /**
   * Weight multipliers per layer, forwarded to the built-in rule when
   * `layerRule: 'default'`. Ignored for a custom `RouteRule`.
   */
  layerWeights?: LayerAwareRuleOptions['weights'];
  /**
   * Score-distribution-adaptive fusion. When true, each route's RRF weight is
   * scaled by its score-shape confidence on this query (steep cliff → up,
   * flat → down). Off by default — fusion uses the fixed preset weights.
   */
  adaptiveFusion?: boolean | AdaptiveWeightOptions;
  /**
   * Attach an `explain` breakdown to each recalled memory (winner route +
   * per-stream fusion weights and their derivation). Only meaningful with
   * `adaptiveFusion`. Off by default.
   */
  explain?: boolean;
  /**
   * Confidence-aware post-fusion reranking. When set, each fused hit is
   * multiplied by a bounded confidence factor so stale / superseded /
   * low-strength memories sink in the top-k without being dropped — a soft,
   * explainable defense against recall pollution. Signals are read
   * metadata-first (conventional `strength` / `importance` / `supersededBy`
   * keys on `doc.metadata`) and fall back to the memory's stats store. Off by
   * default — recall is byte-for-byte unchanged.
   *   - `true`: default bounds, signals from metadata + stats store.
   *   - a config object: tune `floor` / `supersededPenalty` / etc. or supply a
   *     custom `signalOf`. The stats-store `resolve` fallback is wired
   *     automatically unless you override it.
   */
  confidence?: boolean | ConfidenceRerankConfig;
  /**
   * Query-side consistency voting. When set, the final top-k is scanned for
   * pairwise contradictions (P vs ¬P) and the lower-ranked side of each is
   * demoted so the authoritative claim wins and the stale counter-claim sinks
   * — for THIS recall only, never deleting anything. Runs after ranking (where
   * the order and full bodies are available), before content-mode stripping.
   * Off by default — recall is byte-for-byte unchanged.
   *   - `true`: default bounds, kernel `defaultVerdict` heuristic (P/¬P +
   *     antonym table, no LLM).
   *   - a config object: tune `topKWindow` / `floor` / `penaltyPerContradiction`
   *     or inject a custom `verdict` (e.g. a real NLI model), mirroring the
   *     forget sweep's `verdict` hook.
   */
  consistency?: boolean | ConsistencyVotingConfig;
  /**
   * How much of each hit's document body to return:
   *   - `'full'` (default): `doc.pageContent` carries the whole body — recall
   *     behaves exactly as before.
   *   - `'reference'`: strip `doc.pageContent` to empty and instead surface
   *     the drill-down pointers (`id` + `sourceDocIds`) plus `tokenCount` (the
   *     token cost the full body *would* have had). The original stays in
   *     docStore; the caller re-hydrates on demand via `drillDown` / the store.
   *
   * The kernel never summarizes — reference mode only *withholds* the body and
   * hands back deterministic pointers. Rendering a human-readable reference
   * form (an L1 abstract, a code symbol) is an agent-layer concern, keeping the
   * kernel free of any LLM dependency.
   */
  contentMode?: 'full' | 'reference';
}

export interface RecalledMemory<M extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  doc: DocumentInterface<M>;
  score: number;
  source: string;
  parentDoc?: DocumentInterface<M>;
  explain?: RetrievalExplain;
  tokenCount: number;
  sourceDocIds: string[];
}
export class Memory<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly vectorStore: VectorStore<M> | undefined;
  readonly embedder: Embedder | undefined;
  readonly fts: SearchIndex<DocumentInterface<M>> | undefined;
  readonly graph: GraphStore | undefined;
  readonly lessons: LessonStore | undefined;
  readonly docStore: DocStore<M>;
  readonly stats: MemoryStatsStore;
  readonly recordManager: RecordManager | undefined;
  readonly reranker: Reranker<M> | undefined;
  readonly splitter: TextSplitter | undefined;
  private readonly hydeGenerator: HypotheticalAnswerGenerator | undefined;
  private readonly rankerWeights: MemoryRankerWeights | undefined;
  private readonly halfLifeHours: number;
  private readonly perRouteK: number;
  private readonly defaultK: number;
  private readonly fusion: FusionOptions;
  private readonly graphHubPenalty: number;
  private readonly vectorMinScore: number | undefined;
  private readonly sourceIdKey: string;
  private readonly now: () => number;

  constructor(opts: MemoryOptions<M>) {
    // All-or-nothing: half a vector arm would silently drop writes or reads.
    if (!opts.vectorStore !== !opts.embedder) {
      throw new Error(
        'Memory: vectorStore and embedder must be supplied together (or both omitted for the vectorless lane)',
      );
    }
    if (
      opts.vectorStore &&
      opts.embedder &&
      opts.vectorStore.dimensions !== opts.embedder.dimensions
    ) {
      throw new Error(
        `Memory: vectorStore dim ${opts.vectorStore.dimensions} != embedder dim ${opts.embedder.dimensions}`,
      );
    }
    this.vectorStore = opts.vectorStore;
    this.embedder = opts.embedder;
    this.fts = opts.fts;
    this.graph = opts.graph;
    this.lessons = opts.lessons;
    this.docStore = opts.docStore ?? new InMemoryDocStore<M>();
    this.stats = opts.stats ?? new InMemoryMemoryStatsStore();
    this.recordManager = opts.recordManager;
    this.reranker = opts.reranker;

    this.splitter = opts.splitter;
    this.hydeGenerator = opts.hydeGenerator;
    this.rankerWeights = opts.rankerWeights;
    this.halfLifeHours = opts.halfLifeHours ?? 168;
    this.perRouteK = opts.perRouteK ?? 20;
    this.defaultK = opts.k ?? 8;
    this.fusion = opts.fusion ?? {};
    this.graphHubPenalty = opts.graphHubPenalty ?? 0;
    this.vectorMinScore = opts.vectorMinScore;
    this.sourceIdKey = opts.sourceIdKey ?? 'source';
    this.now = opts.now ?? (() => Date.now());
  }

  async remember(input: RememberInput<M>): Promise<RememberResult> {
    if (!input.content || input.content.trim().length === 0) {
      throw new Error('Memory.remember: content is required');
    }
    const sourceId = input.id ?? sha256Fingerprint(input.content, 'mem_');

    const prior = input.id ? await this.docStore.get(sourceId) : undefined;
    const now = this.now();
    const priorStamp = (prior?.metadata as Record<string, unknown> | undefined)?.contentUpdatedAt;
    const contentUpdatedAt =
      prior && prior.pageContent === input.content && typeof priorStamp === 'number'
        ? priorStamp
        : now;
    const metadata: M = {
      ...(input.metadata ?? ({} as M)),
      ...(input.sourceIds && input.sourceIds.length > 0
        ? { sourceIds: [...new Set(input.sourceIds)] }
        : {}),
      contentUpdatedAt,
      [this.sourceIdKey]: sourceId,
    } as M;
    const parent = new Document<M>({
      id: sourceId,
      pageContent: input.content,
      metadata,
    });

    const hasVectorArm = !!(this.vectorStore && this.embedder) && input.enable?.vector !== false;
    const chunks: DocumentInterface<M>[] =
      this.splitter && hasVectorArm ? await this.splitter.splitDocuments([parent]) : [parent];

    for (const c of chunks) {
      (c.metadata as Record<string, unknown>)[this.sourceIdKey] = sourceId;
    }

    let chunkIds: string[];
    const vectorStore = hasVectorArm ? this.vectorStore : undefined;
    const embedder = hasVectorArm ? this.embedder : undefined;
    if (!vectorStore || !embedder) {
      chunkIds = [];
    } else if (this.recordManager) {
      const split = chunks.length > 1 || chunks[0] !== parent;
      const callerOpts = input.indexOptions ?? {};
      const groupId = callerOpts.groupId ?? sourceId;
      const idxResult = await runIndex<M>({
        docs: chunks,
        vectorStore,
        embedder,
        recordManager: this.recordManager,
        options: {
          groupId,
          cleanup: 'incremental',
          ...callerOpts,
          sourceIdKey: this.sourceIdKey,
          ...(split && callerOpts.recordKeyOf === undefined
            ? {
                recordKeyOf: (d) => {
                  const index = (d.metadata as { chunkIndex?: number }).chunkIndex ?? 0;
                  return `${sourceId}#${index}`;
                },
              }
            : {}),
        },
      });
      // We don't get chunk ids back from `index()`; approximate via the
      // record manager keys under this sourceId. Fall back to empty array.
      chunkIds = await safeListChunkIds(this.recordManager, sourceId, groupId);
      void idxResult;
    } else {
      chunkIds = await vectorStore.addDocuments(chunks, embedder);
    }

    await this.docStore.set(sourceId, parent);
    if (this.fts) await this.fts.add(parent);
    await seedStats(this.stats, sourceId, {
      createdAt: now,
      salience: input.salience,
    });

    recordAudit('memory_remember', sourceId, 'system', {
      chunks: chunkIds.length,
      hasFts: !!this.fts,
      hasGraph: !!this.graph,
      hasLessons: !!this.lessons,
    });
    return { id: sourceId, chunkIds };
  }
  async recall(query: QueryInput, options: RecallOptions = {}): Promise<RecalledMemory<M>[]> {
    const q: RagQuery = normalizeQuery(query);
    if (!q.text && !q.vector && !q.asset) {
      throw new Error('Memory.recall: query needs text, vector, or asset');
    }
    const k = options.k ?? q.k ?? this.defaultK;
    const perRouteK = options.perRouteK ?? this.perRouteK;
    const expand = options.expand ?? 'parent';
    const chainLimit = expand === 'none' ? k : Math.max(k * 3, perRouteK);

    let seedRetriever: Retriever<M> = this.buildRouter({
      enable: options.enable,
      weights: options.weights,
      perRouteK,
      layerRule: options.layerRule,
      layerWeights: options.layerWeights,
      adaptiveFusion: options.adaptiveFusion,
      explain: options.explain,
      confidence: options.confidence,
    });

    if (options.hyde) {
      if (!this.hydeGenerator) {
        throw new Error('Memory.recall: hyde=true but no hydeGenerator was configured');
      }
      // HyDE embeds its generated answer, so it needs the vector arm.
      if (!this.embedder) {
        throw new Error('Memory.recall: hyde=true but no embedder was configured');
      }
      seedRetriever = new HydeRetriever<M>({
        retriever: seedRetriever,
        embedder: this.embedder,
        generate: this.hydeGenerator,
        k: perRouteK,
        name: 'hyde-router',
      });
    }

    // Zero-cost rule expansion. Wraps whatever seed we have (router, optionally
    // HyDE) so each generated variant runs the full retrieval. Off by default:
    // when `ruleExpand` is absent the chain is byte-for-byte the prior one.
    if (options.ruleExpand) {
      const expanderOpts: RuleExpanderOptions =
        options.ruleExpand === true ? {} : options.ruleExpand;
      seedRetriever = new MultiQueryRetriever<M>({
        retriever: seedRetriever,
        expander: ruleExpander(expanderOpts),
        perQueryK: perRouteK,
        k: chainLimit,
        sourceIdKey: this.sourceIdKey,
        name: 'rule-expand',
      });
    }

    if (this.graph && options.enable?.graph_expand !== false) {
      seedRetriever = new GraphExpandedRetriever<M>({
        retriever: seedRetriever,
        graph: this.graph,
        docStore: this.docStore,
        sourceIdKey: this.sourceIdKey,
        seedK: perRouteK,
        k: Math.max(k, perRouteK),
        fusion: this.fusion,
        hubPenalty: this.graphHubPenalty,
        name: 'graph-expand',
      });
    }

    let chain: Retriever<M> = new MemoryRankerRetriever<M>({
      retriever: seedRetriever,
      stats: this.stats,
      halfLifeHours: this.halfLifeHours,
      weights: this.rankerWeights,
      fetchK: Math.max(chainLimit * 2, perRouteK),
      k: chainLimit,
      recordAccessOnRead: !options.readOnly,
      sourceIdKey: this.sourceIdKey,
      now: this.now,
      name: 'memory-rank',
    });

    // Consistency voting runs on the ranked top-k (order + full bodies both
    // available here) and before the optional reranker / content-mode strip.
    // Off by default — chain is byte-for-byte unchanged when unset.
    if (options.consistency) {
      const cfg: ConsistencyVotingConfig = options.consistency === true ? {} : options.consistency;
      chain = new ConsistencyVotingRetriever<M>({
        retriever: chain,
        verdict: cfg.verdict ?? defaultVerdictText,
        topKWindow: cfg.topKWindow,
        floor: cfg.floor,
        penaltyPerContradiction: cfg.penaltyPerContradiction,
        minTopicalOverlap: cfg.minTopicalOverlap,
        fetchK: chainLimit,
        k: chainLimit,
        explain: options.explain,
        name: 'memory-consistency',
      });
    }

    if (this.reranker) {
      chain = new ContextualCompressionRetriever<M>({
        retriever: chain,
        reranker: this.reranker,
        fetchK: Math.max(chainLimit * 2, perRouteK),
        k: chainLimit,
        name: 'memory-rerank',
      });
    }

    const hits = await chain.getRelevantDocuments({ ...q, k: chainLimit }, chainLimit);
    const cores =
      expand === 'none'
        ? hits.slice(0, k).map((h) => hitToRecalled<M>(h, this.sourceIdKey))
        : await this.expandHits(hits, k, expand);
    const contentMode = options.contentMode ?? 'full';
    const recalled = cores.map((c) => finalizeRecalled<M>(c, contentMode));
    recordAudit('memory_recall', q.text ?? '', 'system', {
      resultCount: recalled.length,
      readOnly: options.readOnly === true,
      expand,
      contentMode,
    });
    return recalled;
  }

  private async expandHits(
    hits: RetrievedDocument<M>[],
    k: number,
    expand: 'parent' | 'chunk-with-parent',
  ): Promise<RecalledCore<M>[]> {
    const grouped = new Map<
      string,
      { hit: RetrievedDocument<M>; parentId: string; isParent: boolean }
    >();
    for (const hit of hits) {
      const meta = hit.doc.metadata as Record<string, unknown>;
      const parentTag =
        typeof meta[this.sourceIdKey] === 'string' ? (meta[this.sourceIdKey] as string) : undefined;
      // No parent tag → the doc IS its own parent (non-splitter path).
      const parentId = parentTag ?? hit.doc.id ?? '';
      const isParent = parentId === hit.doc.id;
      const prev = grouped.get(parentId);
      if (!prev || hit.score > prev.hit.score) {
        grouped.set(parentId, { hit, parentId, isParent });
      }
    }
    const winners = Array.from(grouped.values())
      .sort((a, b) => b.hit.score - a.hit.score)
      .slice(0, k);

    // Only hit docStore for parents we don't already have in hand. The
    // "isParent" shortcut avoids a redundant lookup when the caller didn't
    // configure a splitter.
    const idsToLoad = winners
      .filter((w) => !w.isParent && w.parentId.length > 0)
      .map((w) => w.parentId);
    const loaded = idsToLoad.length > 0 ? await this.docStore.mget(idsToLoad) : [];
    const parentMap = new Map<string, DocumentInterface<M> | undefined>();
    idsToLoad.forEach((id, i) => {
      parentMap.set(id, loaded[i]);
    });

    return winners.map((w) => {
      const parent = w.isParent ? w.hit.doc : parentMap.get(w.parentId);
      if (expand === 'parent') {
        // Replace chunk with parent. Missing parent → fall back to chunk
        // so a docStore gap doesn't silently drop the hit.
        const doc = parent ?? w.hit.doc;
        return {
          id: w.parentId,
          doc,
          score: w.hit.score,
          source: parent === w.hit.doc ? w.hit.source : `${w.hit.source}:parent`,
          ...(w.hit.explain ? { explain: w.hit.explain } : {}),
        };
      }
      // chunk-with-parent: keep the matching chunk visible, attach parent.
      const out: RecalledCore<M> = {
        id: w.parentId,
        doc: w.hit.doc,
        score: w.hit.score,
        source: w.hit.source,
      };
      if (parent && !w.isParent) out.parentDoc = parent;
      if (w.hit.explain) out.explain = w.hit.explain;
      return out;
    });
  }

  /**
   * Direct hybrid search that returns the raw fused `HybridResult[]` — the
   * same shape as `hybridSearch(streams, query)`. Useful when the caller
   * wants to build their own downstream ranking on top of mem's streams
   * without going through the default chain.
   */
  async fuse(query: QueryInput, opts: RecallOptions = {}): Promise<HybridResult[]> {
    const q = normalizeQuery(query);
    const streams = this.enabledStreams(opts.enable, opts.weights);
    if (streams.length === 0) return [];
    const perRouteK = opts.perRouteK ?? this.perRouteK;
    const streamResults = await Promise.all(
      streams.map(async (s) => ({
        stream: s,
        hits: await s.run({
          text: q.text,
          ...(q.principals !== undefined ? { principals: q.principals } : {}),
        }),
      })),
    );
    void perRouteK;
    return rrfFuse(streamResults, { ...this.fusion, limit: opts.k ?? this.defaultK });
  }

  // --------------------------------------------------------------------
  // Layered memory — drill-down
  // --------------------------------------------------------------------

  /**
   * Follow `metadata.sourceIds` from a recalled memory to load lower-layer
   * documents from the docStore. Pure pointer-walk: no retrieval, no
   * reranking. When a source id is missing from docStore it is silently
   * skipped so a partial gap doesn't drop the caller's whole batch.
   *
   * `maxDepth` controls recursive drill (default 1). Cycles are cut by an
   * in-flight id set.
   */
  async drillDown(
    hit: RecalledMemory<M>,
    opts: { maxDepth?: number } = {},
  ): Promise<RecalledMemory<M>[]> {
    const maxDepth = Math.max(1, opts.maxDepth ?? 1);
    const seen = new Set<string>();
    if (hit.id) seen.add(hit.id);

    const out: RecalledMemory<M>[] = [];
    let frontier: RecalledMemory<M>[] = [hit];

    for (let depth = 0; depth < maxDepth; depth++) {
      const ids: string[] = [];
      for (const h of frontier) {
        const meta = h.doc.metadata as Record<string, unknown> | undefined;
        for (const id of readSourceIds(meta)) {
          if (!seen.has(id)) {
            seen.add(id);
            ids.push(id);
          }
        }
      }
      if (ids.length === 0) break;
      const loaded = await this.docStore.mget(ids);
      const next: RecalledMemory<M>[] = [];
      ids.forEach((id, i) => {
        const doc = loaded[i];
        if (!doc) return;
        const rec = finalizeRecalled<M>(
          {
            id,
            doc,
            // Score decays with depth so downstream sorting still ranks the
            // originating hit above its evidence.
            score: hit.score * 0.5 ** (depth + 1),
            source: `drilldown:${depth + 1}`,
          },
          'full',
        );
        out.push(rec);
        next.push(rec);
      });
      frontier = next;
    }
    return out;
  }

  // --------------------------------------------------------------------
  // Delete / lifecycle
  // --------------------------------------------------------------------

  async forget(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    // Vector — remove by sourceId prefix. When record manager is present
    // it holds the authoritative chunk id list; otherwise we assume ids
    // are chunk ids (single-chunk memories).
    if (this.recordManager) {
      for (const id of ids) {
        const chunkIds = await safeListChunkIds(this.recordManager, id);
        if (chunkIds.length > 0) await this.vectorStore?.delete(chunkIds);
        await this.recordManager.delete(chunkIds.length > 0 ? chunkIds : [id]);
      }
    } else {
      await this.vectorStore?.delete(ids);
    }
    await this.docStore.delete(ids);
    if (this.fts) for (const id of ids) await this.fts.remove(id);
    // Duck-type stats deletion — both InMemory and Sqlite variants expose
    // `.delete(ids)`; other backends may not.
    const anyStats = this.stats as unknown as { delete?: (ids: string[]) => Promise<void> | void };
    if (typeof anyStats.delete === 'function') await anyStats.delete(ids);
    recordAudit('memory_forget', ids.join(','), 'system', { count: ids.length });
  }

  async close(): Promise<void> {
    this.vectorStore?.close();
    if (this.fts) await this.fts.close();
  }

  // --------------------------------------------------------------------
  // Internals — the router lives here so `recall` reads top-down.
  // --------------------------------------------------------------------

  private buildRouter(args: {
    enable: RecallOptions['enable'];
    weights: RecallOptions['weights'];
    perRouteK: number;
    layerRule?: RecallOptions['layerRule'];
    layerWeights?: RecallOptions['layerWeights'];
    adaptiveFusion?: RecallOptions['adaptiveFusion'];
    explain?: RecallOptions['explain'];
    confidence?: RecallOptions['confidence'];
  }): Retriever<M> {
    const routes: Record<string, Route<M>> = {};

    if (this.vectorStore && this.embedder && args.enable?.vector !== false) {
      routes.vector = {
        retriever: new VectorRetriever<M>({
          vectorStore: this.vectorStore,
          embedder: this.embedder,
          k: args.perRouteK,
          minScore: this.vectorMinScore,
          name: 'vector',
        }),
        weight: args.weights?.vector ?? RECOMMENDED_FUSION_WEIGHTS.vector,
      };
    }

    if (this.fts && args.enable?.fts !== false) {
      const fts = this.fts;
      routes.fts = {
        retriever: makeStreamRetriever<M>('fts', async (q) => {
          if (!q.text) return [];
          // Bag-of-words recall: a natural-language question's function words
          // never all co-occur in the answer, so AND (the parser default)
          // zeroes recall. OR matches any term and ranks by BM25 — the same
          // recall floor a typical BM25 SearchIndex uses. Explicit operators in
          // the query still override this.
          const opts: SearchOptions = {
            query: q.text,
            limit: args.perRouteK,
            defaultOp: 'OR',
            ...(q.principals !== undefined ? { principals: q.principals } : {}),
          };
          const results = await fts.search(opts);
          return results.map((r) => ({
            doc: r.doc,
            score: r.score,
            source: 'fts',
          }));
        }),
        weight: args.weights?.fts ?? RECOMMENDED_FUSION_WEIGHTS.fts,
      };
    }

    if (this.graph && args.enable?.graph_fts !== false) {
      const graph = this.graph;
      const sourceIdKey = this.sourceIdKey;
      const docStore = this.docStore;
      routes.graph_fts = {
        retriever: makeStreamRetriever<M>('graph_fts', async (q) => {
          if (!q.text || !graph.searchNodesFts) return [];
          // Query the graph with entity signal only — see graphQueryTerms.
          const terms = graphQueryTerms(q.text);
          if (!terms) return [];
          const nodeHits = await graph.searchNodesFts(terms, { limit: args.perRouteK });

          const N = docStore.count ? await docStore.count() : 0;
          const scoreBySource = new Map<string, number>();
          for (const n of nodeHits) {
            const df = n.node.sourceIds.length;

            if (N > 0 && df / N > GRAPH_FTS_STOP_ENTITY_DF_RATIO) continue;
            const idf = N > 0 ? Math.log(1 + N / Math.max(1, df)) : 1;
            const weighted = n.score * idf;
            for (const sid of n.node.sourceIds) {
              const prev = scoreBySource.get(sid);
              if (prev === undefined || weighted > prev) scoreBySource.set(sid, weighted);
            }
          }
          if (scoreBySource.size === 0) return [];
          const ranked = [...scoreBySource.entries()].sort((a, b) => b[1] - a[1]);
          const ids = ranked.map(([id]) => id);
          const docs = await docStore.mget(ids);
          return ranked.map(([id, score], i) => {
            const doc = docs[i];
            if (!doc) {
              return {
                doc: {
                  id,
                  pageContent: '',
                  metadata: { [sourceIdKey]: id, [GRAPH_STUB_METADATA_KEY]: true } as unknown as M,
                },
                score,
                source: 'graph_fts:stub',
              };
            }
            return { doc, score, source: 'graph_fts' };
          });
        }),
        weight: args.weights?.graph_fts ?? RECOMMENDED_FUSION_WEIGHTS.graph_fts,
        // Graph nodes carry entity mentions — closest to raw L0 evidence.
        layer: 'L0',
      };
    }

    if (this.lessons && args.enable?.lesson !== false) {
      const lessons = this.lessons;
      const sourceIdKey = this.sourceIdKey;
      routes.lesson = {
        retriever: makeStreamRetriever<M>('lesson', async (q) => {
          if (!q.text) return [];
          const stream = lessonRecallStream(lessons, { limit: args.perRouteK });
          const rawHits = await stream.run({ text: q.text });
          return rawHits.map((h) => {
            const lesson = (
              h.metadata as {
                lesson?: {
                  id: string;
                  content: string;
                  ownerUserId?: string;
                  ownerAgentId?: string;
                  visibility?: string;
                  scopeTags?: string[];
                };
              }
            )?.lesson;
            return {
              doc: {
                id: h.sourceId,
                pageContent: lesson?.content ?? '',
                metadata: {
                  [sourceIdKey]: h.sourceId,
                  kind: 'lesson',
                  // Ownership rides through verbatim so a caller-side access
                  // filter can judge this hit like any other memory. The kernel
                  // itself never interprets these.
                  ...(lesson?.ownerAgentId !== undefined ? { agentId: lesson.ownerAgentId } : {}),
                  ...(lesson?.ownerUserId !== undefined ? { ownerUserId: lesson.ownerUserId } : {}),
                  ...(lesson?.visibility !== undefined ? { visibility: lesson.visibility } : {}),
                  ...(lesson?.scopeTags && lesson.scopeTags.length > 0
                    ? { scopeTags: lesson.scopeTags }
                    : {}),
                } as unknown as M,
              },
              score: h.score,
              source: 'lesson',
            } satisfies RetrievedDocument<M>;
          });
        }),
        weight: args.weights?.lesson ?? RECOMMENDED_FUSION_WEIGHTS.lesson,
        // Lessons are distilled, cross-episode experience — persona-like L2.
        layer: 'L2',
      };
    }

    // Whether the vector arm is actually in play this recall. The fts
    // question-query down-weight only makes sense when vector is there to pick
    // up the slack; in the vectorless lane it would just weaken the one primary
    // arm. Follows the rule that the lexical arm stays primary and
    // the graph arm stays the weakest supplement — never inverted per query.
    const hasVector = !!this.vectorStore && !!this.embedder && args.enable?.vector !== false;
    const rules: Array<{ target: '*' | string; rule: RouteRule<M> }> = [
      // Short keyword queries lean on FTS/graph_fts; long questions lean on vector.
      {
        target: 'vector',
        rule: (f) => (f.looksKeyword ? 0.7 : undefined),
      },
      {
        target: 'fts',
        // Keyword queries: boost lexical. Question queries: cede to vector only
        // when vector exists — otherwise keep fts at full base weight so the
        // vectorless lane's primary arm isn't kneecapped.
        rule: (f) => (f.looksKeyword ? 1.3 : f.looksQuestion && hasVector ? 0.6 : undefined),
      },
      // graph_fts intentionally has NO per-query boost: it is a supplementary
      // arm (base weight 0.6 < fts 0.8) and must never outrank the lexical arm.
      // When the query carries no entity signal the route returns [] (skipped)
      // inside the retriever; when it does, base weight is the right ceiling.
      // Boosting it here (the old 1.4) let entity-only graph hits push correct
      // BM25 results out of top-k — the recall dilution this fix removes.
    ];

    // Layer-aware weighting is opt-in (Day 2). When enabled it runs *after*
    // the base rules, so it only fires on routes the base rules left at
    // fallback (returns undefined otherwise).
    if (args.layerRule === 'default') {
      rules.push({ target: '*', rule: layerAwareRule<M>({ weights: args.layerWeights }) });
    } else if (typeof args.layerRule === 'function') {
      rules.push({ target: '*', rule: args.layerRule as RouteRule<M> });
    }

    // Confidence rerank config. When the caller enabled it (bool or object) we
    // supply a default stats-store `resolve` fallback so recency/salience reach
    // the reranker without the caller wiring a store by hand — unless they
    // passed their own `resolve`. Signals still resolve metadata-first.
    let confidence: ConfidenceRerankConfig<M> | boolean | undefined = args.confidence;
    if (args.confidence) {
      const cfg: ConfidenceRerankConfig<M> = args.confidence === true ? {} : args.confidence;
      const graph = this.graph;
      confidence = {
        ...cfg,
        resolve: cfg.resolve ?? ((ids) => this.resolveConfidenceFromStats(ids)),
        ...(graph && !cfg.graphSignal
          ? {
              graphSignal: async (ids: string[]) => {
                const found = await graphConflictsForSources(graph, ids);
                return ids.map((id) => found.get(id));
              },
            }
          : {}),
      };
    }

    return new QueryRouterRetriever<M>({
      routes,
      k: args.perRouteK,
      perRouteK: args.perRouteK,
      fusion: this.fusion,
      rules,
      adaptive: args.adaptiveFusion,
      explain: args.explain,
      sourceIdKey: this.sourceIdKey,
      confidence,
      name: 'memory-router',
    });
  }

  private async resolveConfidenceFromStats(
    ids: string[],
  ): Promise<Array<ConfidenceSignal | undefined>> {
    const stats = await this.stats.mget(ids);
    const now = this.now();
    return stats.map((s) => {
      if (!s) return undefined;
      const last = s.lastAccessedAt ?? s.createdAt;
      const recencyDays = last !== undefined ? Math.max(0, (now - last) / 86_400_000) : undefined;
      const sig: ConfidenceSignal = {};
      if (recencyDays !== undefined) sig.recencyDays = recencyDays;
      if (s.salience !== undefined) sig.importance = s.salience;
      return sig.recencyDays === undefined && sig.importance === undefined ? undefined : sig;
    });
  }

  private enabledStreams(enable?: RecallOptions['enable'], weights?: RecallOptions['weights']) {
    const streams: ReturnType<typeof vectorStream>[] = [];
    if (this.vectorStore && this.embedder && enable?.vector !== false) {
      streams.push(
        vectorStream(this.vectorStore, this.embedder, {
          weight: weights?.vector,
          limit: this.perRouteK,
        }),
      );
    }
    if (this.fts && enable?.fts !== false) {
      streams.push(
        externalFtsStream(this.fts, {
          weight: weights?.fts,
          limit: this.perRouteK,
        }),
      );
    }
    if (this.graph && enable?.graph_fts !== false) {
      streams.push(
        nodeFtsStream(this.graph, {
          weight: weights?.graph_fts,
          limit: this.perRouteK,
        }),
      );
    }
    if (this.graph && enable?.graph_expand !== false) {
      streams.push(
        graphExpandStream(this.graph, {
          weight: weights?.graph_expand,
          maxResults: this.perRouteK,
          hubPenalty: this.graphHubPenalty,
        }),
      );
    }
    if (this.lessons && enable?.lesson !== false) {
      streams.push(
        lessonRecallStream(this.lessons, {
          weight: weights?.lesson,
          limit: this.perRouteK,
        }),
      );
    }
    return streams;
  }
}

/**
 * Shortcut that mirrors mem's other subsystem factories (`hybridSearch`,
 * `createRagPipeline`). Some callers prefer a factory over `new`.
 */
export function createMemory<M extends Record<string, unknown> = Record<string, unknown>>(
  opts: MemoryOptions<M>,
): Memory<M> {
  return new Memory<M>(opts);
}

export async function createMemoryAt<M extends Record<string, unknown> = Record<string, unknown>>(
  opts: MemoryStoreOptions & {
    embedder?: Embedder;
    /** Passthrough tuning forwarded to the Memory constructor. */
    memory?: Omit<
      MemoryOptions<M>,
      'vectorStore' | 'embedder' | 'fts' | 'graph' | 'recordManager' | 'stats' | 'docStore'
    >;
  },
): Promise<{ memory: Memory<M>; store: MemoryStore }> {
  const { embedder, memory: memoryOpts, ...storeOpts } = opts;
  // Without an embedder the vector arm cannot exist at either end. Silently
  // overriding `vector: true` would hand back a store that reads as hybrid but
  // behaves vectorless, so say so instead.
  if (!embedder && storeOpts.enable?.vector === true) {
    throw new Error(
      'createMemoryAt: enable.vector=true requires an embedder; pass one or omit `enable.vector` for the vectorless lane',
    );
  }
  const store = await openMemoryStore({
    ...(embedder ? { dimensions: embedder.dimensions } : {}),
    ...storeOpts,
    // No embedder → no vector arm at either end, so skip the vec_* tables.
    enable: { ...(storeOpts.enable ?? {}), ...(embedder ? {} : { vector: false }) },
  });
  const memory = new Memory<M>({
    ...(memoryOpts ?? {}),
    ...(embedder && store.vectorStore
      ? { vectorStore: store.vectorStore as VectorStore<M>, embedder }
      : {}),
    fts: store.fts as SearchIndex<DocumentInterface<M>> | undefined,
    graph: store.graph,
    recordManager: store.recordManager,
    stats: store.stats,
    docStore: store.docStore as DocStore<M>,
  });
  return { memory, store };
}

export const GRAPH_FTS_STOP_ENTITY_DF_RATIO = 0.9;

export function graphQueryTerms(text: string): string {
  const tokens = extractEntityTokens(text);

  if (tokens.length < 2 && !/"[^"]+"/.test(text)) return '';
  return tokens.join(' ');
}

function makeStreamRetriever<M extends Record<string, unknown>>(
  name: string,
  fn: (q: RagQuery) => Promise<RetrievedDocument<M>[]>,
): Retriever<M> {
  return {
    name,
    async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
      const q = normalizeQuery(input);
      const hits = await fn(q);
      const limit = k ?? q.k ?? hits.length;
      return hits.slice(0, limit);
    },
  };
}

function hitToRecalled<M extends Record<string, unknown>>(
  hit: RetrievedDocument<M>,
  sourceIdKey: string,
): RecalledCore<M> {
  const meta = hit.doc.metadata as Record<string, unknown>;
  const id =
    hit.doc.id ?? (typeof meta[sourceIdKey] === 'string' ? (meta[sourceIdKey] as string) : '');
  const out: RecalledCore<M> = { id, doc: hit.doc, score: hit.score, source: hit.source };
  if (hit.explain) out.explain = hit.explain;
  return out;
}

type RecalledCore<M extends Record<string, unknown>> = Omit<
  RecalledMemory<M>,
  'tokenCount' | 'sourceDocIds'
>;

function finalizeRecalled<M extends Record<string, unknown>>(
  core: RecalledCore<M>,
  mode: 'full' | 'reference',
): RecalledMemory<M> {
  const meta = core.doc.metadata as Record<string, unknown>;
  const tokenCount = approxTokenLength(core.doc.pageContent);
  const sourceDocIds = readSourceIds(meta);
  const doc =
    mode === 'reference'
      ? new Document<M>({ id: core.doc.id, pageContent: '', metadata: core.doc.metadata })
      : core.doc;
  const out: RecalledMemory<M> = {
    ...core,
    doc,
    tokenCount,
    sourceDocIds,
  };

  if (mode === 'reference' && sourceDocIds.length === 0 && core.id) {
    out.sourceDocIds = [core.id];
  }
  return out;
}

async function seedStats(
  stats: MemoryStatsStore,
  id: string,
  seed: { createdAt: number; salience?: number },
): Promise<void> {
  // InMemory / Sqlite stores have a sync `.seed()`, Postgres an async one —
  // best-effort duck-type, awaited so a remote seed cannot race the next read.
  const anyStats = stats as unknown as {
    seed?: (id: string, s: { createdAt: number; salience?: number }) => void | Promise<void>;
  };
  if (typeof anyStats.seed === 'function') {
    await anyStats.seed(id, seed);
    return;
  }
  // Fallback: record a synthetic access so at least createdAt is captured.
  await stats.recordAccess(id, seed.createdAt);
}

async function safeListChunkIds(
  rm: RecordManager,
  sourceId: string,
  groupId?: string,
): Promise<string[]> {
  try {
    const keys = await rm.listKeys({ groupId });
    const out: string[] = [];
    // Split writes key records `<sourceId>#<chunkIndex>` (see `remember`), so a
    // parent owns every record whose key is the parent id or is scoped under it.
    const prefix = `${sourceId}#`;
    for (const key of keys) {
      const rec = await rm.get(key);
      if (rec && (rec.sourceId === sourceId || rec.sourceId.startsWith(prefix))) {
        out.push(rec.vectorId);
      }
    }
    return out;
  } catch {
    return [];
  }
}

// Re-export DocumentInput so `Memory` consumers don't need to reach into rag.
export type { DocumentInput };
