import type { Reranker, RerankerOptions, ScoredDoc } from './types.js';

/**
 * Compose multiple rerankers into a sequential pipeline. Each stage sees
 * the output of the previous one; `topK`/`threshold` provided to the
 * pipeline apply only to the *final* stage so individual stages can keep
 * fuller candidate pools for their re-scoring logic.
 *
 * Typical pipeline:
 *   1. LlmReranker (re-score top 10 by judgement)
 *   2. ScoreThresholdFilter (final cut)
 */
export class RerankerPipeline<M extends Record<string, unknown> = Record<string, unknown>>
  implements Reranker<M>
{
  readonly name = 'pipeline';
  private readonly stages: Reranker<M>[];

  constructor(stages: Reranker<M>[]) {
    if (stages.length === 0) throw new Error('RerankerPipeline: at least one stage required');
    this.stages = stages;
  }

  async compress(
    docs: ScoredDoc<M>[],
    query: string,
    opts: RerankerOptions = {},
  ): Promise<ScoredDoc<M>[]> {
    let current = docs;
    for (let i = 0; i < this.stages.length; i++) {
      const isLast = i === this.stages.length - 1;
      current = await this.stages[i].compress(current, query, isLast ? opts : {});
    }
    return current;
  }
}
