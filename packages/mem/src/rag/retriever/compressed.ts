import type { Reranker } from '../rerank/types.js';
import type { QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { RetrievedDocument, Retriever } from './types.js';

export interface ContextualCompressionRetrieverOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  retriever: Retriever<M>;
  reranker: Reranker<M>;
  /** Fetch N docs from the inner retriever before rerank. */
  fetchK?: number;
  /** Return top K after rerank. */
  k?: number;
  threshold?: number;
  name?: string;
}

/**
 * Two-stage retriever: pull a wider candidate set from an inner retriever,
 * then apply a `Reranker` (LLM judge or threshold filter)
 * to compress / re-rank.
 *
 * Conceptually equivalent to langchainjs's `ContextualCompressionRetriever`.
 * The inner retriever can be anything — VectorRetriever, HybridRetriever,
 * MultiQueryRetriever, or a custom one.
 */
export class ContextualCompressionRetriever<
  M extends Record<string, unknown> = Record<string, unknown>,
> implements Retriever<M>
{
  readonly name: string;
  private readonly retriever: Retriever<M>;
  private readonly reranker: Reranker<M>;
  private readonly fetchK: number;
  private readonly defaultK: number;
  private readonly threshold: number | undefined;

  constructor(opts: ContextualCompressionRetrieverOptions<M>) {
    this.retriever = opts.retriever;
    this.reranker = opts.reranker;
    this.fetchK = opts.fetchK ?? 20;
    this.defaultK = opts.k ?? 4;
    this.threshold = opts.threshold;
    this.name = opts.name ?? 'compressed';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q = normalizeQuery(input);
    if (!q.text) throw new Error('ContextualCompressionRetriever requires a text query');
    const limit = k ?? q.k ?? this.defaultK;
    const candidates = await this.retriever.getRelevantDocuments(q, this.fetchK);
    // Preserve any adaptive-fusion explain payload across the reranker, which
    // only sees {doc, score}. Keyed by doc identity.
    const explainByDoc = new Map<string, RetrievedDocument<M>['explain']>();
    for (const c of candidates) {
      if (c.explain && c.doc.id) explainByDoc.set(c.doc.id, c.explain);
    }
    const reranked = await this.reranker.compress(
      candidates.map((c) => ({ doc: c.doc, score: c.score })),
      q.text,
      { topK: limit, threshold: this.threshold },
    );
    return reranked.map((r) => {
      const explain = r.doc.id ? explainByDoc.get(r.doc.id) : undefined;
      return {
        doc: r.doc,
        score: r.score,
        source: `${this.retriever.name}+${this.reranker.name}`,
        ...(explain ? { explain } : {}),
      };
    });
  }
}
