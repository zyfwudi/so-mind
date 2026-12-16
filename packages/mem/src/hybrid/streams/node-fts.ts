import type { GraphNodeType, GraphStore } from '../../graph';
import type { RetrievalHit, RetrievalStream } from '../types';

export interface NodeFtsStreamOptions {
  name?: string;
  weight?: number;
  limit?: number;
  types?: GraphNodeType[];
}

export function nodeFtsStream(
  store: GraphStore,
  options: NodeFtsStreamOptions = {},
): RetrievalStream {
  return {
    name: options.name ?? 'node_fts',
    weight: options.weight,
    async run(query) {
      if (!store.searchNodesFts) return [];
      const text = query.text ?? query.entities?.join(' ') ?? '';
      if (!text.trim()) return [];

      const hits = await store.searchNodesFts(text, {
        limit: options.limit ?? 40,
        project: query.project ?? undefined,
        types: options.types,
      });

      const out: RetrievalHit[] = [];
      hits.forEach((hit, idx) => {
        for (const sourceId of hit.node.sourceIds) {
          out.push({
            sourceId,
            score: hit.score,
            rank: idx + 1,
            metadata: { nodeId: hit.node.id, nodeName: hit.node.name },
          });
        }
      });
      return out;
    },
  };
}
