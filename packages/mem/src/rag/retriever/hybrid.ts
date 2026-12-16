import { rrfFuse } from '../../hybrid/fusion.js';
import type {
  FusionOptions,
  HybridResult,
  RetrievalHit,
  RetrievalQuery,
  RetrievalStream,
} from '../../hybrid/types.js';
import type { QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { RetrievedDocument, Retriever } from './types.js';

export interface HybridRetrieverOptions {
  streams: RetrievalStream[];
  fusion?: FusionOptions;
  k?: number;
  name?: string;
}

/**
 * Multi-stream retriever — bridges arbitrary `RetrievalStream`s (FTS,
 * vector, graph, lesson recall, ...) via Reciprocal Rank Fusion. Reuses
 * mem's existing `rrfFuse` so the fusion semantics line up with
 * `hybridSearch()` callers across the package.
 *
 * Each stream's `metadata.doc` (or `metadata.content`) is plucked into the
 * resulting `RetrievedDocument.doc`. Streams that don't carry a Document
 * payload still surface their `sourceId` as a content stub.
 */
export class HybridRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly streams: RetrievalStream[];
  private readonly fusion: FusionOptions;
  private readonly defaultK: number;

  constructor(opts: HybridRetrieverOptions) {
    if (opts.streams.length === 0) throw new Error('HybridRetriever: at least one stream required');
    this.streams = opts.streams;
    this.fusion = opts.fusion ?? {};
    this.defaultK = opts.k ?? 8;
    this.name = opts.name ?? 'hybrid';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q = normalizeQuery(input);
    const retrievalQuery: RetrievalQuery = {
      text: q.text,
    };
    const limit = k ?? q.k ?? this.defaultK;
    const fusionOpts: FusionOptions = { ...this.fusion, limit };

    const streamResults = await Promise.all(
      this.streams.map(async (stream) => ({
        stream,
        hits: await stream.run(retrievalQuery),
      })),
    );
    const fused: HybridResult[] = rrfFuse(streamResults, fusionOpts);

    return fused.map((result) => projectDocument<M>(result));
  }
}

function projectDocument<M extends Record<string, unknown>>(result: HybridResult): RetrievedDocument<M> {
  const winner = pickPrimaryStream(result);
  const meta = winner?.metadata ?? {};
  const doc = (meta.doc ?? meta.document) as
    | { pageContent?: string; metadata?: M; id?: string }
    | undefined;
  const pageContent =
    doc?.pageContent ??
    (typeof meta.content === 'string' ? (meta.content as string) : '') ??
    '';
  const metadata = (doc?.metadata ?? meta) as M;
  return {
    doc: {
      id: doc?.id ?? result.sourceId,
      pageContent,
      metadata,
    },
    score: result.fusedScore,
    source: winner?.name ?? 'hybrid',
  };
}

function pickPrimaryStream(result: HybridResult): { name: string; metadata?: Record<string, unknown> } | null {
  let best: { name: string; rank: number; metadata?: Record<string, unknown> } | null = null;
  for (const [name, contrib] of Object.entries(result.streams)) {
    if (!best || contrib.rank < best.rank) {
      best = { name, rank: contrib.rank, metadata: contrib.metadata };
    }
  }
  return best;
}

export type { RetrievalHit, RetrievalStream, RetrievalQuery };
