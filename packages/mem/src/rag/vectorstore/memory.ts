import { recordAudit } from '../../shared/audit.js';
import { passesPrincipals } from '../../principals.js';
import { makeCosineScorer, matchesFilter } from './math.js';
import { BaseVectorStore } from './base.js';
import type {
  ScoredVectorRecord,
  VectorRecord,
  VectorSearchOptions,
} from './types.js';

export interface InMemoryVectorStoreOptions {
  dimensions: number;
  name?: string;
}

export class InMemoryVectorStore<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends BaseVectorStore<M> {
  readonly dimensions: number;
  private readonly name: string;
  private vectors = new Map<string, VectorRecord<M>>();

  constructor(opts: InMemoryVectorStoreOptions) {
    super();
    this.dimensions = opts.dimensions;
    this.name = opts.name ?? 'memory';
  }

  async addVectors(records: VectorRecord<M>[]): Promise<void> {
    for (const r of records) {
      this.assertDim(r.vector, 'addVectors');
      this.vectors.set(r.id, { ...r, createdAt: r.createdAt ?? Date.now() });
    }
    recordAudit('rag_add_vectors', this.name, 'system', { count: records.length });
  }

  async similaritySearch(
    query: Float32Array,
    opts: VectorSearchOptions = {},
  ): Promise<ScoredVectorRecord<M>[]> {
    this.assertDim(query, 'similaritySearch');
    const k = opts.k ?? 4;
    const scoreOf = makeCosineScorer(query);
    const scored: ScoredVectorRecord<M>[] = [];
    for (const r of this.vectors.values()) {
      if (!matchesFilter(r, opts.filter)) continue;
      if (!passesPrincipals(r.metadata, opts.principals)) continue;
      const score = scoreOf(r.vector);
      if (opts.minScore !== undefined && score < opts.minScore) continue;
      scored.push({ record: r, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, k);
  }

  async delete(ids: string[]): Promise<void> {
    for (const id of ids) this.vectors.delete(id);
    recordAudit('rag_delete_vectors', this.name, 'system', { count: ids.length });
  }

  async count(): Promise<number> {
    return this.vectors.size;
  }

  close(): void {
    this.vectors.clear();
  }
}
