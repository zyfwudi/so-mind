import type { RetrievalHit, RetrievalStream } from '../../hybrid/types.js';
import type { Embedder } from '../embeddings/types.js';
import type { VectorStore } from '../vectorstore/types.js';

export interface VectorStreamOptions {
  /** Name used in the fused result map. Default 'vector'. */
  name?: string;
  /** Stream weight for RRF. */
  weight?: number;
  /** Per-stream top-K. */
  limit?: number;
  /** Optional MMR knobs — applied on top of vector store similarity. */
  mmr?: { fetchK?: number; lambda?: number };
}

export function vectorStream<M extends Record<string, unknown> = Record<string, unknown>>(
  store: VectorStore<M>,
  embedder: Embedder,
  options: VectorStreamOptions = {},
): RetrievalStream {
  if (store.dimensions !== embedder.dimensions) {
    throw new Error(
      `vectorStream: store dim ${store.dimensions} != embedder dim ${embedder.dimensions}`,
    );
  }
  const k = options.limit ?? 20;
  return {
    name: options.name ?? 'vector',
    weight: options.weight,
    async run(query) {
      if (!query.text || !query.text.trim()) return [];
      const vector = await embedder.embedQuery(query.text);
      const hits = options.mmr
        ? await store.maxMarginalRelevanceSearch(vector, {
            k,
            fetchK: options.mmr.fetchK,
            lambda: options.mmr.lambda,
            ...(query.principals !== undefined ? { principals: query.principals } : {}),
          })
        : await store.similaritySearch(vector, {
            k,
            ...(query.principals !== undefined ? { principals: query.principals } : {}),
          });
      return hits.map<RetrievalHit>((hit, idx) => ({
        sourceId: hit.record.id,
        score: hit.score,
        rank: idx + 1,
        metadata: {
          doc: {
            id: hit.record.id,
            pageContent: hit.record.content,
            metadata: hit.record.metadata,
          },
          content: hit.record.content,
        },
      }));
    },
  };
}
