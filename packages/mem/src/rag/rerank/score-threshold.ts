import type { Reranker, RerankerOptions, ScoredDoc } from './types.js';

export interface ScoreThresholdFilterOptions {
  threshold?: number;
  topK?: number;
}

/**
 * Trivial reranker that simply applies a threshold and/or topK cut on the
 * incoming scores without re-scoring. Useful as a final stage in a
 * RerankerPipeline.
 */
export class ScoreThresholdFilter<M extends Record<string, unknown> = Record<string, unknown>>
  implements Reranker<M>
{
  readonly name = 'score-threshold';
  private readonly threshold: number | undefined;
  private readonly topK: number | undefined;

  constructor(opts: ScoreThresholdFilterOptions = {}) {
    this.threshold = opts.threshold;
    this.topK = opts.topK;
  }

  async compress(
    docs: ScoredDoc<M>[],
    _query: string,
    opts: RerankerOptions = {},
  ): Promise<ScoredDoc<M>[]> {
    const threshold = opts.threshold ?? this.threshold;
    const topK = opts.topK ?? this.topK;
    let out = docs;
    if (threshold !== undefined) out = out.filter((d) => d.score >= threshold);
    if (topK !== undefined) out = out.slice(0, topK);
    return out;
  }
}
