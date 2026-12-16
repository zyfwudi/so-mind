import type { Reranker, RerankerOptions, ScoredDoc } from './types.js';

export type LlmScorer<M extends Record<string, unknown> = Record<string, unknown>> = (
  query: string,
  doc: ScoredDoc<M>,
) => Promise<number>;

export interface LlmRerankerOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  scorer: LlmScorer<M>;
  /** Concurrency for parallel scoring. */
  concurrency?: number;
  /** Truncate input pool before scoring (LLM calls are expensive). */
  maxCandidates?: number;
}

/**
 * LLM-as-judge reranker. The caller injects a `scorer` function that takes
 * `(query, doc)` and returns a relevance score in [0, 1] (or any monotonic
 * scale). mem does not bundle an LLM client — typical use is to call an
 * external chat API and ask for a number, then parse it.
 *
 * Useful when domain-specific judgement matters more than embedding
 * similarity (e.g. "does this snippet answer the user's question?").
 */
export class LlmReranker<M extends Record<string, unknown> = Record<string, unknown>>
  implements Reranker<M>
{
  readonly name = 'llm';
  private readonly scorer: LlmScorer<M>;
  private readonly concurrency: number;
  private readonly maxCandidates: number;

  constructor(opts: LlmRerankerOptions<M>) {
    this.scorer = opts.scorer;
    this.concurrency = opts.concurrency ?? 4;
    this.maxCandidates = opts.maxCandidates ?? 20;
  }

  async compress(
    docs: ScoredDoc<M>[],
    query: string,
    opts: RerankerOptions = {},
  ): Promise<ScoredDoc<M>[]> {
    const pool = docs.slice(0, this.maxCandidates);
    if (pool.length <= 1) return applyPostFilter(pool, opts);
    const out: ScoredDoc<M>[] = new Array(pool.length);
    let cursor = 0;
    const workers: Promise<void>[] = [];
    for (let w = 0; w < Math.min(this.concurrency, pool.length); w++) {
      workers.push(
        (async () => {
          while (true) {
            const idx = cursor++;
            if (idx >= pool.length) return;
            try {
              const score = await this.scorer(query, pool[idx]);
              out[idx] = { doc: pool[idx].doc, score };
            } catch {
              out[idx] = pool[idx];
            }
          }
        })(),
      );
    }
    await Promise.all(workers);
    out.sort((a, b) => b.score - a.score);
    return applyPostFilter(out, opts);
  }
}

function applyPostFilter<M extends Record<string, unknown>>(
  docs: ScoredDoc<M>[],
  opts: RerankerOptions,
): ScoredDoc<M>[] {
  let out = docs;
  if (opts.threshold !== undefined) out = out.filter((d) => d.score >= opts.threshold!);
  if (opts.topK !== undefined) out = out.slice(0, opts.topK);
  return out;
}
