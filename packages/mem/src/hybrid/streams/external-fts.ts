import type { SearchIndex } from '../../search';
import type { RetrievalHit, RetrievalStream } from '../types';

export interface ExternalFtsStreamOptions {
  name?: string;
  weight?: number;
  limit?: number;
}

export function externalFtsStream<T>(
  index: SearchIndex<T>,
  options: ExternalFtsStreamOptions = {},
): RetrievalStream {
  return {
    name: options.name ?? 'external_fts',
    weight: options.weight,
    async run(query) {
      if (!query.text || !query.text.trim()) return [];
      const results = await index.search({
        query: query.text,
        limit: options.limit ?? 40,
        ...(query.principals !== undefined ? { principals: query.principals } : {}),
      });
      const hits: RetrievalHit[] = results.map((r, idx) => ({
        sourceId: r.id,
        score: r.score,
        rank: idx + 1,
        metadata: { doc: r.doc },
      }));
      return hits;
    },
  };
}
