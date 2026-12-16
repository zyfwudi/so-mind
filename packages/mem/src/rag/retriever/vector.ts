import type { Embedder } from '../embeddings/types.js';
import type { Asset, QueryInput, RagQuery } from '../types.js';
import { normalizeQuery } from '../types.js';
import type {
  MMRSearchOptions,
  ScoredVectorRecord,
  VectorSearchOptions,
  VectorStore,
} from '../vectorstore/types.js';
import type { RetrievedDocument, Retriever } from './types.js';

export interface VectorRetrieverOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  vectorStore: VectorStore<M>;
  embedder: Embedder;
  /** Default number of docs to return. */
  k?: number;
  /** When set, use MMR for diversity. */
  mmr?: { fetchK?: number; lambda?: number };
  /** Static metadata filter applied to every query. */
  filter?: VectorSearchOptions['filter'];
  minScore?: number;
  name?: string;
}

export class VectorRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly store: VectorStore<M>;
  private readonly embedder: Embedder;
  private readonly defaultK: number;
  private readonly mmrOpts: { fetchK?: number; lambda?: number } | undefined;
  private readonly filter: VectorSearchOptions['filter'];
  private readonly minScore: number | undefined;

  constructor(opts: VectorRetrieverOptions<M>) {
    if (opts.vectorStore.dimensions !== opts.embedder.dimensions) {
      throw new Error(
        `VectorRetriever: store dim ${opts.vectorStore.dimensions} != embedder dim ${opts.embedder.dimensions}`,
      );
    }
    this.store = opts.vectorStore;
    this.embedder = opts.embedder;
    this.defaultK = opts.k ?? 4;
    this.mmrOpts = opts.mmr;
    this.filter = opts.filter;
    this.minScore = opts.minScore;
    this.name = opts.name ?? 'vector';
  }

  async getRelevantDocuments(
    input: QueryInput,
    k?: number,
  ): Promise<RetrievedDocument<M>[]> {
    const q: RagQuery = normalizeQuery(input);
    const vector = await this.embedQuery(q);
    const limit = k ?? q.k ?? this.defaultK;
    const filter = (q.filter ?? this.filter) as VectorSearchOptions['filter'];

    let hits: ScoredVectorRecord<M>[];
    if (this.mmrOpts) {
      const opts: MMRSearchOptions = {
        k: limit,
        filter,
        minScore: this.minScore,
        ...(q.principals !== undefined ? { principals: q.principals } : {}),
        fetchK: this.mmrOpts.fetchK,
        lambda: this.mmrOpts.lambda,
      };
      hits = await this.store.maxMarginalRelevanceSearch(vector, opts);
    } else {
      hits = await this.store.similaritySearch(vector, {
        k: limit,
        filter,
        minScore: this.minScore,
        ...(q.principals !== undefined ? { principals: q.principals } : {}),
      });
    }

    return hits.map((h) => ({
      doc: {
        id: h.record.id,
        pageContent: h.record.content,
        metadata: h.record.metadata,
      },
      score: h.score,
      source: this.name,
    }));
  }

  private async embedQuery(q: RagQuery): Promise<Float32Array> {
    if (q.vector) {
      if (q.vector.length !== this.embedder.dimensions) {
        throw new Error(
          `VectorRetriever: provided query vector dim ${q.vector.length} != embedder dim ${this.embedder.dimensions}`,
        );
      }
      return q.vector;
    }
    if (q.asset) return embedAsset(this.embedder, q.asset);
    if (q.text === undefined) {
      throw new Error('VectorRetriever: query has no text, vector, or asset');
    }
    return this.embedder.embedQuery(q.text);
  }
}

export async function embedAsset(embedder: Embedder, asset: Asset): Promise<Float32Array> {
  if (embedder.embedAsset) return embedder.embedAsset(asset);
  if (asset.modality === 'text' || asset.modality === 'markdown') {
    const text = typeof asset.data === 'string' ? asset.data : '';
    return embedder.embedQuery(text);
  }
  if (asset.modality === 'image' && embedder.embedImage) {
    const src = asset.data ?? asset.uri;
    if (src === undefined) throw new Error('embedAsset(image): missing data/uri');
    return embedder.embedImage(src as string | Buffer);
  }
  throw new Error(`embedAsset: embedder does not support modality '${asset.modality}'`);
}
