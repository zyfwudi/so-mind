import type {
  FusionOptions,
  HybridResult,
  RetrievalHit,
  RetrievalStream,
} from './types';

interface StreamResults {
  stream: RetrievalStream;
  hits: RetrievalHit[];
}

export function rrfFuse(
  results: StreamResults[],
  opts: FusionOptions = {},
): HybridResult[] {
  const k = opts.k ?? 60;
  const defaultWeight = opts.defaultWeight ?? 1.0;
  const fused = new Map<string, HybridResult>();

  for (const { stream, hits } of results) {
    const weight = stream.weight ?? defaultWeight;
    hits.forEach((hit, idx) => {
      const rank = hit.rank ?? idx + 1;
      let entry = fused.get(hit.sourceId);
      if (!entry) {
        entry = { sourceId: hit.sourceId, fusedScore: 0, streams: {} };
        fused.set(hit.sourceId, entry);
      }
      if (!entry.streams[stream.name]) {
        entry.streams[stream.name] = {
          rank,
          score: hit.score,
          metadata: hit.metadata,
        };
        entry.fusedScore += weight * (1 / (k + rank));
      }
    });
  }

  return Array.from(fused.values()).sort((a, b) => b.fusedScore - a.fusedScore);
}
