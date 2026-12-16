import { rrfFuse } from '../../hybrid/fusion.js';
import type { FusionOptions } from '../../hybrid/types.js';
import type { DocumentInterface, QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { DocStore } from './docstore.js';
import type { RetrievedDocument, Retriever } from './types.js';

/**
 * Reserved metadata key marking a doc the kernel synthesized from a graph hit
 * because the source doc was missing from the doc store. Such a doc has no owner
 * fields and its body is graph text derived from other sources, so consumers that
 * enforce access control must not treat it as a normal untagged memory.
 */
export const GRAPH_STUB_METADATA_KEY = 'graphStub' as const;

/**
 * One structurally-related neighbor surfaced by a graph expansion. Both the
 * memory graph (`expandFromIds`) and the code fact graph
 * (`expandFromQualifiedNames`) produce this same shape, which is what lets the
 * two expanded retrievers share a fusion/hydration pipeline.
 */
export interface ExpansionHit {
  /** sourceId of the reached node — used to fuse with, and hydrate against, seeds. */
  sourceId: string;
  /** Decays with hop distance so nearer nodes rank higher. */
  score: number;
  /** Number of edges traversed from the seed. */
  pathLength: number;
  /** Human-readable trail (e.g. "calls → imports"). Keeps expansion explainable. */
  graphContext: string;
}

export interface GraphExpandedBaseOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Inner retriever that produces the seed hits. */
  retriever: Retriever<M>;
  /**
   * Optional DocStore used to hydrate the *expanded* sourceIds back into
   * `DocumentInterface`s. When absent, expanded hits carry only their
   * `sourceId` in `doc.id` and a `graphContext` string in `pageContent` —
   * enough for downstream rerankers or LLM prompts, but lossy compared to the
   * original document.
   */
  docStore?: DocStore<M>;
  /**
   * Metadata key on inner-retriever docs that yields the seed sourceId feeding
   * into expansion. Default: `'source'` — matches the indexing subsystem's
   * default `sourceIdKey`.
   */
  sourceIdKey?: string;
  /** Fetch this many seeds from the inner retriever. Default 10. */
  seedK?: number;
  /** Final k after RRF fusion. Default 8. */
  k?: number;
  /** RRF fusion options (k, weights). */
  fusion?: FusionOptions;
  /** RRF weight on the seed retriever stream. Default 1.0. */
  seedWeight?: number;
  /** RRF weight on the graph-expansion stream. Subclass supplies the default. */
  expandWeight?: number;
  name?: string;
}

/**
 * Shared machinery for the two-signal "seed then graph-expand" retrievers:
 * fetch semantic seeds, expand them across a graph into structurally-related
 * neighbors, RRF-fuse the two streams so a doc hit by both ranks highest, then
 * hydrate the expanded-only hits from a DocStore (or synthesize a stub from
 * `graphContext`).
 *
 * Subclasses provide only the expansion step — walking the memory graph vs the
 * code fact graph — plus the fusion stream name and default expand weight.
 * Everything else (seed collection, fusion, hydration, result shaping) lives
 * here so the two variants never drift.
 */
export abstract class GraphExpandedBaseRetriever<
  M extends Record<string, unknown> = Record<string, unknown>,
> implements Retriever<M>
{
  readonly name: string;
  protected readonly retriever: Retriever<M>;
  protected readonly docStore: DocStore<M> | undefined;
  protected readonly sourceIdKey: string;
  protected readonly seedK: number;
  protected readonly defaultK: number;
  protected readonly fusion: FusionOptions;
  protected readonly seedWeight: number;
  protected readonly expandWeight: number;

  /** RRF stream name for the expansion signal (e.g. 'graph_expand'). */
  protected abstract readonly expandStreamName: string;

  /**
   * Expand seed sourceIds into structurally-related neighbors. Implementations
   * walk their respective graph; an empty result degrades to the seed retriever.
   */
  protected abstract expand(seedSourceIds: string[], query: QueryInput): Promise<ExpansionHit[]>;

  /**
   * Hook to decorate an expansion-only hit's document before it is returned
   * (seed hits keep their original doc untouched). Default is identity. The
   * code-fact subclass overrides this to stamp `track:'knowledge'` + provenance
   * so structurally-bridged code symbols get knowledge-line treatment at recall
   * — a tag that must NOT apply to the memory-graph variant, whose neighbors are
   * episodic. Kept here (not in the map body) so both variants share one
   * pipeline while only the code one opts into the tag.
   */
  protected decorateExpanded(doc: DocumentInterface<M>): DocumentInterface<M> {
    return doc;
  }

  constructor(opts: GraphExpandedBaseOptions<M>, defaults: { name: string; expandWeight: number }) {
    this.retriever = opts.retriever;
    this.docStore = opts.docStore;
    this.sourceIdKey = opts.sourceIdKey ?? 'source';
    this.seedK = opts.seedK ?? 10;
    this.defaultK = opts.k ?? 8;
    this.fusion = opts.fusion ?? {};
    this.seedWeight = opts.seedWeight ?? 1.0;
    this.expandWeight = opts.expandWeight ?? defaults.expandWeight;
    this.name = opts.name ?? defaults.name;
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q = normalizeQuery(input);
    const limit = k ?? q.k ?? this.defaultK;

    const seeds = await this.retriever.getRelevantDocuments(q, this.seedK);
    if (seeds.length === 0) return [];

    // Build a lookup so we can hydrate seed hits after fusion. Keyed by the
    // sourceId derived from metadata (falling back to doc.id).
    const seedById = new Map<string, RetrievedDocument<M>>();
    const seedSourceIds: string[] = [];
    for (const s of seeds) {
      const sid = readSourceId(s.doc, this.sourceIdKey);
      if (!sid) continue;
      if (!seedById.has(sid)) {
        seedById.set(sid, s);
        seedSourceIds.push(sid);
      }
    }
    // Docs carry no sourceId — nothing to expand from, degrade to seed retriever.
    if (seedSourceIds.length === 0) return seeds.slice(0, limit);

    const expanded = await this.expand(seedSourceIds, q);
    // No structural neighbors — degrade to the seed retriever.
    if (expanded.length === 0) return seeds.slice(0, limit);

    const fused = rrfFuse(
      [
        {
          stream: { name: 'seed', weight: this.seedWeight, run: async () => [] },
          hits: seeds.map((s, i) => ({
            sourceId: readSourceId(s.doc, this.sourceIdKey) ?? s.doc.id ?? `__seed_${i}`,
            score: s.score,
            rank: i + 1,
          })),
        },
        {
          stream: { name: this.expandStreamName, weight: this.expandWeight, run: async () => [] },
          hits: expanded.map((x, i) => ({
            sourceId: x.sourceId,
            score: x.score,
            rank: i + 1,
            metadata: { graphContext: x.graphContext, pathLength: x.pathLength },
          })),
        },
      ],
      { ...this.fusion, limit },
    );

    // Hydrate: seed hits keep their doc, expanded-only hits get looked up in
    // docStore (if present) or synthesized from graphContext.
    const expandedIds = fused.filter((r) => !seedById.has(r.sourceId)).map((r) => r.sourceId);
    const hydrated = this.docStore
      ? await this.docStore.mget(expandedIds)
      : expandedIds.map(() => undefined);
    const hydratedMap = new Map<string, DocumentInterface<M> | undefined>();
    expandedIds.forEach((id, i) => {
      hydratedMap.set(id, hydrated[i]);
    });

    return fused.map((r) => {
      const seed = seedById.get(r.sourceId);
      if (seed) {
        return {
          doc: seed.doc,
          score: r.fusedScore,
          source: `${this.name}:seed`,
          ...(seed.explain ? { explain: seed.explain } : {}),
        };
      }
      const doc = hydratedMap.get(r.sourceId);
      if (doc) {
        return { doc: this.decorateExpanded(doc), score: r.fusedScore, source: `${this.name}:expand` };
      }
      const ctx = r.streams[this.expandStreamName]?.metadata as
        | { graphContext?: string; pathLength?: number }
        | undefined;
      return {
        doc: this.decorateExpanded({
          id: r.sourceId,
          pageContent: ctx?.graphContext ?? '',
          metadata: {
            [this.sourceIdKey]: r.sourceId,
            [GRAPH_STUB_METADATA_KEY]: true,
            graphContext: ctx?.graphContext,
            pathLength: ctx?.pathLength,
          } as unknown as M,
        }),
        score: r.fusedScore,
        source: `${this.name}:expand-stub`,
      };
    });
  }
}

export function readSourceId(doc: DocumentInterface, key: string): string | undefined {
  const v = (doc.metadata as Record<string, unknown>)[key];
  if (typeof v === 'string' && v.length > 0) return v;
  return doc.id;
}
