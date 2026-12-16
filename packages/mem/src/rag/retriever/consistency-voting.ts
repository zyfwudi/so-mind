import {
  consistencyVote,
  type ConsistencyVoteOptions,
  type VoteVerdict,
} from '../../hybrid/consistency-vote.js';
import type { QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { RetrievedDocument, Retriever } from './types.js';

export interface ConsistencyVotingRetrieverOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends ConsistencyVoteOptions {
  /** Inner retriever producing the ranked candidates to vote over. */
  retriever: Retriever<M>;
  /** Pairwise contradiction verdict over two hit texts. */
  verdict: VoteVerdict;
  /** Fetch N candidates from the inner retriever before voting. */
  fetchK?: number;
  /** Return top K after voting. */
  k?: number;
  /** Attach a per-hit `consistency` breakdown to `explain`. */
  explain?: boolean;
  name?: string;
}

/**
 * Post-ranking consistency voting. Pulls candidates from an inner retriever
 * (already recency/frequency/confidence-ranked), runs a pairwise contradiction
 * vote over their bodies, and demotes the lower-scoring side of each
 * contradiction so the authoritative claim wins and the stale counter-claim
 * sinks — never dropped, only reordered for THIS recall.
 *
 * Mounted after the ranker (where the top-k order and full `pageContent` are
 * both available) and before any content-mode stripping. Structure mirrors
 * `ContextualCompressionRetriever`, including explain-payload preservation.
 */
export class ConsistencyVotingRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly retriever: Retriever<M>;
  private readonly verdict: VoteVerdict;
  private readonly fetchK: number;
  private readonly defaultK: number;
  private readonly explain: boolean;
  private readonly voteOpts: ConsistencyVoteOptions;

  constructor(opts: ConsistencyVotingRetrieverOptions<M>) {
    this.retriever = opts.retriever;
    this.verdict = opts.verdict;
    this.fetchK = opts.fetchK ?? 20;
    this.defaultK = opts.k ?? 8;
    this.explain = opts.explain ?? false;
    this.voteOpts = {
      topKWindow: opts.topKWindow,
      floor: opts.floor,
      penaltyPerContradiction: opts.penaltyPerContradiction,
      minTopicalOverlap: opts.minTopicalOverlap,
    };
    this.name = opts.name ?? 'consistency-vote';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q = normalizeQuery(input);
    const limit = k ?? q.k ?? this.defaultK;
    const candidates = await this.retriever.getRelevantDocuments(q, this.fetchK);
    if (candidates.length === 0) return [];

    // Empty-text hits (reference-mode upstream, stub hits) get a stable synthetic
    // id and are skipped by the vote (blank text is never a contradiction party).
    const voteHits = candidates.map((c, i) => ({
      id: c.doc.id ?? `__idx_${i}`,
      text: c.doc.pageContent ?? '',
      score: c.score,
    }));
    const { factors, reasons } = consistencyVote(voteHits, this.verdict, this.voteOpts);

    const rescored = candidates.map((c, i) => {
      const id = voteHits[i].id;
      const factor = factors[id] ?? 1;
      const out: RetrievedDocument<M> = { ...c, score: c.score * factor };
      if (this.explain) {
        const reason = reasons[id];
        const base = c.explain ?? { winnerRoute: c.source };
        out.explain = { ...base, consistency: reason };
      }
      return out;
    });
    rescored.sort((a, b) => b.score - a.score);
    return rescored.slice(0, limit);
  }
}
