import { expandFromIds, type GraphStore } from '../../graph/index.js';
import type { QueryInput } from '../types.js';
import {
  type ExpansionHit,
  GraphExpandedBaseRetriever,
  type GraphExpandedBaseOptions,
} from './graph-expanded-base.js';

export interface GraphExpandedRetrieverOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends GraphExpandedBaseOptions<M> {
  /** Graph store used to expand from seed sourceIds. */
  graph: GraphStore;
  /** Depth passed to graph expansion. Default 1. */
  maxDepth?: number;
  /** Max nodes returned by graph expansion. Default 20. */
  maxExpandedResults?: number;
  /** Damp expansion through entities that back many sources. Default 0 (off). */
  hubPenalty?: number;
}

/**
 * Two-signal retriever: seed via semantic similarity, then expand via the
 * memory knowledge graph. Neighbors reached by 1–2 hops become additional
 * candidates, and the two streams are fused with RRF so a doc hit by both
 * signals ranks above a doc hit by only one.
 *
 * Cheap to add because seeds are already retrieved; the graph traversal uses
 * `expandFromIds` which mem already ships. Compared to spinning up an entire
 * HybridRetriever with a graph stream, this variant does not require the caller
 * to precompute `seedSourceIds` — the seed retriever supplies them.
 */
export class GraphExpandedRetriever<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends GraphExpandedBaseRetriever<M> {
  protected readonly expandStreamName = 'graph_expand';
  private readonly graph: GraphStore;
  private readonly maxDepth: number;
  private readonly maxExpandedResults: number;
  private readonly hubPenalty: number;

  constructor(opts: GraphExpandedRetrieverOptions<M>) {
    super(opts, { name: 'graph-expanded', expandWeight: 0.7 });
    this.graph = opts.graph;
    this.maxDepth = opts.maxDepth ?? 1;
    this.maxExpandedResults = opts.maxExpandedResults ?? 20;
    this.hubPenalty = opts.hubPenalty ?? 0;
  }

  protected async expand(seedSourceIds: string[], query: QueryInput): Promise<ExpansionHit[]> {
    return expandFromIds(this.graph, {
      sourceIds: seedSourceIds,
      maxDepth: this.maxDepth,
      maxResults: this.maxExpandedResults,
      asOf: (query as { asOf?: string }).asOf,
      hubPenalty: this.hubPenalty,
    });
  }
}
