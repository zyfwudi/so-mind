import type { Embedder } from '../embeddings/types.js';
import type { QueryInput, RagQuery } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { RetrievedDocument, Retriever } from './types.js';

export type HypotheticalAnswerGenerator = (query: string) => Promise<string | string[]> | string | string[];

export interface HydeRetrieverOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * Underlying retriever. Must accept a `RagQuery` with a `vector` field
   * (VectorRetriever qualifies) — HyDE routes around text embedding by
   * pre-embedding the hypothetical answer(s).
   */
  retriever: Retriever<M>;
  /**
   * Embedder used to embed the LLM-generated hypothetical answer(s).
   * Must be the same model / dimensionality as the one that indexed the
   * corpus, otherwise the vector space won't align.
   */
  embedder: Embedder;
  /**
   * User-supplied hook that turns a query into one or more hypothetical
   * answer strings. mem stays LLM-agnostic — plug in whatever completion
   * API you use.
   */
  generate: HypotheticalAnswerGenerator;
  /**
   * When true (default), also embed the original query and average it in
   * with the hypothetical answers. This hedges against a bad LLM
   * hallucination pulling the vector too far off.
   */
  blendOriginal?: boolean;
  /** Final k. */
  k?: number;
  name?: string;
}

/**
 * Hypothetical Document Embeddings. Ask an LLM to *pretend to answer* the
 * query, embed that answer, and search with the answer's vector. Short
 * queries embed poorly; a full-length fake answer sits closer to the real
 * answer documents in vector space, boosting recall.
 *
 * mem does not ship an LLM — the caller injects `generate`. Multiple
 * hypothetical answers are averaged (component-wise) before search.
 * If `blendOriginal` is on, the original query's embedding is included
 * in the average with equal weight.
 */
export class HydeRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly retriever: Retriever<M>;
  private readonly embedder: Embedder;
  private readonly generate: HypotheticalAnswerGenerator;
  private readonly blendOriginal: boolean;
  private readonly defaultK: number;

  constructor(opts: HydeRetrieverOptions<M>) {
    this.retriever = opts.retriever;
    this.embedder = opts.embedder;
    this.generate = opts.generate;
    this.blendOriginal = opts.blendOriginal ?? true;
    this.defaultK = opts.k ?? 4;
    this.name = opts.name ?? 'hyde';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q: RagQuery = normalizeQuery(input);
    if (!q.text) throw new Error('HydeRetriever requires a text query');
    const limit = k ?? q.k ?? this.defaultK;

    const raw = await this.generate(q.text);
    const answers = (Array.isArray(raw) ? raw : [raw]).map((s) => s.trim()).filter(Boolean);
    if (answers.length === 0) {
      // Nothing to hydrate with — fall back to the plain query.
      return this.retriever.getRelevantDocuments({ ...q, k: limit }, limit);
    }

    const texts = this.blendOriginal ? [q.text, ...answers] : answers;
    const vectors = await this.embedder.embedDocuments(texts);
    const blended = averageVectors(vectors, this.embedder.dimensions);

    const hits = await this.retriever.getRelevantDocuments(
      { ...q, vector: blended, k: limit },
      limit,
    );
    return hits.map((h) => ({ ...h, source: `${this.retriever.name}+${this.name}` }));
  }
}

function averageVectors(vectors: Float32Array[], dim: number): Float32Array {
  if (vectors.length === 0) throw new Error('averageVectors: no vectors provided');
  const out = new Float32Array(dim);
  for (const v of vectors) {
    if (v.length !== dim) {
      throw new Error(`averageVectors: dim mismatch (expected ${dim}, got ${v.length})`);
    }
    for (let i = 0; i < dim; i++) out[i] += v[i];
  }
  const n = vectors.length;
  for (let i = 0; i < dim; i++) out[i] /= n;
  return out;
}
