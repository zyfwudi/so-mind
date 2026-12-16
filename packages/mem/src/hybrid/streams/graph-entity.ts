import { searchByEntities, type GraphStore } from '../../graph';
import type { RetrievalHit, RetrievalStream } from '../types';

export interface GraphEntityStreamOptions {
  name?: string;
  weight?: number;
  maxDepth?: number;
  maxResults?: number;
}

export function graphEntityStream(
  store: GraphStore,
  options: GraphEntityStreamOptions = {},
): RetrievalStream {
  return {
    name: options.name ?? 'graph_entity',
    weight: options.weight,
    async run(query) {
      if (!query.entities || query.entities.length === 0) return [];
      const r = await searchByEntities(store, {
        entities: query.entities,
        maxDepth: options.maxDepth,
        maxResults: options.maxResults ?? 40,
        project: query.project,
        asOf: query.asOf,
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
