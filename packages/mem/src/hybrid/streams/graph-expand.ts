import { expandFromIds, type GraphStore } from '../../graph';
import type { RetrievalHit, RetrievalStream } from '../types';

export interface GraphExpandStreamOptions {
  name?: string;
  weight?: number;
  maxDepth?: number;
  maxResults?: number;
  /** Damp expansion through entities that back many sources. Default 0 (off). */
  hubPenalty?: number;
}

export function graphExpandStream(
  store: GraphStore,
  options: GraphExpandStreamOptions = {},
): RetrievalStream {
  return {
    name: options.name ?? 'graph_expand',
    weight: options.weight,
    async run(query) {
      if (!query.seedSourceIds || query.seedSourceIds.length === 0) return [];
      const r = await expandFromIds(store, {
        sourceIds: query.seedSourceIds,
        maxDepth: options.maxDepth,
        maxResults: options.maxResults ?? 40,
        asOf: query.asOf,
        ...(options.hubPenalty !== undefined ? { hubPenalty: options.hubPenalty } : {}),
      });
      const hits: RetrievalHit[] = r.map((x, idx) => ({
        sourceId: x.sourceId,
        score: x.score,
        rank: idx + 1,
        metadata: { graphContext: x.graphContext, pathLength: x.pathLength },
      }));
      return hits;
    },
  };
}
