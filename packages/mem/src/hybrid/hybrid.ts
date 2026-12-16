import { recordAudit } from '../shared';
import { rrfFuse } from './fusion';
import type {
  FusionOptions,
  HybridResult,
  RetrievalQuery,
  RetrievalStream,
} from './types';

export async function hybridSearch(
  streams: RetrievalStream[],
  query: RetrievalQuery,
  opts: FusionOptions = {},
): Promise<HybridResult[]> {
  if (streams.length === 0) return [];

  const results = await Promise.all(
    streams.map(async (stream) => ({ stream, hits: await stream.run(query) })),
  );
  const fused = rrfFuse(results, opts);
  const out = opts.limit !== undefined ? fused.slice(0, opts.limit) : fused;
  recordAudit('hybrid_search', query.text ?? query.entities?.join('|') ?? '', 'system', {
    streamCount: streams.length,
    resultCount: out.length,
  });
  return out;
}
