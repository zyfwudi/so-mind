import { sha256Fingerprint } from '../../shared/fingerprint.js';
import type { Embedder } from '../embeddings/types.js';
import type { DocumentInterface } from '../types.js';
import { mmr } from './math.js';
import type {
  MMRSearchOptions,
  ScoredVectorRecord,
  VectorRecord,
  VectorSearchOptions,
  VectorStore,
} from './types.js';

export abstract class BaseVectorStore<M extends Record<string, unknown> = Record<string, unknown>>
  implements VectorStore<M>
{
  abstract readonly dimensions: number;

  abstract addVectors(records: VectorRecord<M>[]): Promise<void>;
  abstract similaritySearch(
    vector: Float32Array,
    opts?: VectorSearchOptions,
  ): Promise<ScoredVectorRecord<M>[]>;
  abstract delete(ids: string[]): Promise<void>;
  abstract count(): Promise<number>;
  abstract close(): void;

  /** True when running in a degraded / fallback path. Overridden by Sqlite. */
  isDegraded(): boolean {
    return false;
  }

  async addDocuments(docs: DocumentInterface<M>[], embedder: Embedder): Promise<string[]> {
    if (embedder.dimensions !== this.dimensions) {
      throw new Error(
        `${this.constructor.name}.addDocuments: embedder dim ${embedder.dimensions} != store dim ${this.dimensions}`,
      );
    }
    const ids = docs.map((d) => d.id ?? sha256Fingerprint(d.pageContent, 'doc_'));
    // Embed `embedContent` when a splitter supplied it (e.g. heading-path
    // prefix), but always store/echo the clean `pageContent`.
    const vectors = await embedder.embedDocuments(docs.map((d) => d.embedContent ?? d.pageContent));
    await this.addVectors(
      docs.map((d, i) => ({
        id: ids[i],
        vector: vectors[i],
        content: d.pageContent,
        metadata: d.metadata,
      })),
    );
    return ids;
  }

  async maxMarginalRelevanceSearch(
    query: Float32Array,
    opts: MMRSearchOptions,
  ): Promise<ScoredVectorRecord<M>[]> {
    const k = opts.k ?? 4;
    const fetchK = opts.fetchK ?? Math.max(k * 4, 20);
    const lambda = opts.lambda ?? 0.5;
    const pool = await this.similaritySearch(query, {
      k: fetchK,
      filter: opts.filter,
      minScore: opts.minScore,
      ...(opts.principals !== undefined ? { principals: opts.principals } : {}),
    });
    const picked = mmr(
      query,
      pool.map((p) => ({ id: p.record.id, vector: p.record.vector, baseScore: p.score })),
      k,
      lambda,
    );
    const byId = new Map(pool.map((p) => [p.record.id, p]));
    return picked.map((s) => ({ record: byId.get(s.id)!.record, score: s.score }));
  }

  /** Uniform dimension-mismatch guard shared by subclass primitives. */
  protected assertDim(vec: Float32Array, where: string): void {
    if (vec.length !== this.dimensions) {
      throw new Error(
        `${this.constructor.name}.${where}: dimension mismatch (expected ${this.dimensions}, got ${vec.length})`,
      );
    }
  }
}
