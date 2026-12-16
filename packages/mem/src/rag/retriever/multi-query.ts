import type { QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { RetrievedDocument, Retriever } from './types.js';

export type QueryExpander = (query: string) => Promise<string[]> | string[];

export interface MultiQueryRetrieverOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  retriever: Retriever<M>;
  /**
   * Synchronous or async function that produces N query variants from the
   * user's original query. Typical implementations call an LLM. mem does
   * not provide a default — you bring your own.
   */
  expander: QueryExpander;
  /** Include the original query alongside generated variants. Default true. */
  includeOriginal?: boolean;
  /** Per-query k passed to the inner retriever. */
  perQueryK?: number;
  /** Final k after deduplication. Defaults to perQueryK. */
  k?: number;
  /**
   * Metadata key naming a hit's source (parent) id. When set, variants are
   * merged per source — one variant may surface a chunk where another surfaces
   * its parent. Omitted → merge on `doc.id`.
   */
  sourceIdKey?: string;
  name?: string;
}

/**
 * Multi-query retrieval — runs the inner retriever once per query variant
 * and deduplicates by document id, summing scores so docs that surface in
 * multiple expansions float to the top.
 *
 * Mirrors langchainjs's MultiQueryRetriever but stays LLM-agnostic: the
 * `expander` callback decides how to generate variants (LLM, rule-based,
 * synonym expansion, etc.).
 */
export class MultiQueryRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly retriever: Retriever<M>;
  private readonly expander: QueryExpander;
  private readonly includeOriginal: boolean;
  private readonly perQueryK: number;
  private readonly defaultK: number;
  private readonly sourceIdKey: string | undefined;

  constructor(opts: MultiQueryRetrieverOptions<M>) {
    this.retriever = opts.retriever;
    this.expander = opts.expander;
    this.includeOriginal = opts.includeOriginal ?? true;
    this.perQueryK = opts.perQueryK ?? 4;
    this.defaultK = opts.k ?? this.perQueryK;
    this.sourceIdKey = opts.sourceIdKey;
    this.name = opts.name ?? 'multi-query';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q = normalizeQuery(input);
    if (!q.text) throw new Error('MultiQueryRetriever requires a text query');
    const limit = k ?? q.k ?? this.defaultK;

    const variants = await this.expander(q.text);
    const queries = this.includeOriginal ? [q.text, ...variants] : variants;
    const seen = Array.from(new Set(queries.map((s) => s.trim()).filter(Boolean)));

    const results = await Promise.all(
      seen.map((text) => this.retriever.getRelevantDocuments({ ...q, text }, this.perQueryK)),
    );
    const merged = new Map<string, RetrievedDocument<M>>();
    for (const batch of results) {
      for (const hit of batch) {
        const id = this.keyOf(hit) ?? hashContent(hit.doc.pageContent);
        const existing = merged.get(id);
        if (existing) existing.score += hit.score;
        else merged.set(id, { ...hit });
      }
    }
    return Array.from(merged.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  private keyOf(hit: RetrievedDocument<M>): string | undefined {
    if (this.sourceIdKey) {
      const v = (hit.doc.metadata as Record<string, unknown> | undefined)?.[this.sourceIdKey];
      if (typeof v === 'string' && v.length > 0) return v;
    }
    return hit.doc.id;
  }
}

function hashContent(content: string): string {
  let h = 5381;
  for (let i = 0; i < content.length; i++) h = ((h << 5) + h + content.charCodeAt(i)) | 0;
  return `cnt_${(h >>> 0).toString(36)}`;
}
