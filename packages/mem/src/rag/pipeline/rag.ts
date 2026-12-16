import type { Reranker } from '../rerank/types.js';
import type { Retriever, RetrievedDocument } from '../retriever/types.js';
import type { QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';

export interface RagPipelineOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  retriever: Retriever<M>;
  reranker?: Reranker<M>;
  /** topK passed to the (optional) reranker after retrieval. */
  topK?: number;
  /** Fetch this many candidates from the retriever before rerank. */
  fetchK?: number;
}

export interface RagResult<M extends Record<string, unknown> = Record<string, unknown>> {
  query: string;
  documents: RetrievedDocument<M>[];
}

/**
 * Glue layer: retrieve → (rerank) → return. Stops short of generation —
 * mem is a memory/retrieval library, not an LLM wrapper. The caller passes
 * the returned documents into whatever LLM chain or prompt template they
 * use.
 *
 *   const pipe = createRagPipeline({ retriever, reranker });
 *   const { documents } = await pipe.run("how do I configure X?");
 */
export function createRagPipeline<M extends Record<string, unknown> = Record<string, unknown>>(
  opts: RagPipelineOptions<M>,
) {
  const topK = opts.topK ?? 4;
  const fetchK = opts.fetchK ?? (opts.reranker ? 20 : topK);
  return {
    async run(input: QueryInput): Promise<RagResult<M>> {
      const q = normalizeQuery(input);
      const queryText = q.text ?? '';
      const candidates = await opts.retriever.getRelevantDocuments(q, fetchK);
      if (!opts.reranker) {
        return { query: queryText, documents: candidates.slice(0, topK) };
      }
      const reranked = await opts.reranker.compress(
        candidates.map((c) => ({ doc: c.doc, score: c.score })),
        queryText,
        { topK },
      );
      return {
        query: queryText,
        documents: reranked.map((r) => ({
          doc: r.doc,
          score: r.score,
          source: `${opts.retriever.name}+${opts.reranker?.name ?? 'none'}`,
        })),
      };
    },
  };
}
