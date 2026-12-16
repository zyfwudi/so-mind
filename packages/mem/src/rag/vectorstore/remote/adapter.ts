import { sha256Fingerprint } from '../../../shared/fingerprint.js';
import { passesPrincipals } from '../../../principals.js';
import type { DocumentInterface } from '../../types.js';
import { matchesFilter, mmr } from '../math.js';
import type {
  MMRSearchOptions,
  ScoredVectorRecord,
  VectorRecord,
  VectorSearchOptions,
  VectorStore,
} from '../types.js';
import type { RemoteVectorStore, WrappedRemoteOptions } from './types.js';

export function wrapRemote<M extends Record<string, unknown> = Record<string, unknown>>(
  remote: RemoteVectorStore<M>,
  opts: WrappedRemoteOptions = {},
): VectorStore<M> {
  const embedder = opts.embedder;

  const store: VectorStore<M> = {
    dimensions: remote.dimensions,
    isDegraded() {
      return false;
    },
    async addVectors(records) {
      await remote.upsert(records.map((r) => ({ ...r })));
    },
    async addDocuments(docs, e) {
      const useEmbedder = e ?? embedder;
      if (!useEmbedder) {
        throw new Error(
          'wrapRemote: addDocuments requires an embedder; pass one to wrapRemote(opts.embedder) or to addDocuments',
        );
      }
      if (useEmbedder.dimensions !== remote.dimensions) {
        throw new Error(
          `wrapRemote.addDocuments: embedder dim ${useEmbedder.dimensions} != remote dim ${remote.dimensions}`,
        );
      }
      const ids = docs.map((d) => d.id ?? sha256Fingerprint(d.pageContent, 'doc_'));
      const vectors = await useEmbedder.embedDocuments(docs.map((d) => d.pageContent));
      await remote.upsert(
        docs.map((d, i) => ({
          id: ids[i],
          vector: vectors[i],
          content: d.pageContent,
          metadata: d.metadata,
        })),
      );
      return ids;
    },
    async similaritySearch(
      vector: Float32Array,
      o: VectorSearchOptions = {},
    ): Promise<ScoredVectorRecord<M>[]> {
      const k = o.k ?? 4;
      const isOpaqueFilter = o.filter && typeof o.filter !== 'function';
      const remoteFilter = isOpaqueFilter && !isPlainEqFilter(o.filter) ? o.filter : undefined;
      const results = await remote.queryByVector(vector, {
        k: Math.max(k * 2, k),
        filter: remoteFilter,
        includeVectors: false,
      });
      const out: ScoredVectorRecord<M>[] = [];
      for (const r of results) {
        const record: VectorRecord<M> = {
          id: r.id,
          vector: r.vector ?? new Float32Array(remote.dimensions),
          content: r.content,
          metadata: r.metadata,
        };
        if (!matchesFilter(record, o.filter)) continue;
        if (!passesPrincipals(record.metadata, o.principals)) continue;
        const score = r.score ?? 0;
        if (o.minScore !== undefined && score < o.minScore) continue;
        out.push({ record, score });
        if (out.length >= k) break;
      }
      return out;
    },
    async maxMarginalRelevanceSearch(
      vector: Float32Array,
      o: MMRSearchOptions,
    ): Promise<ScoredVectorRecord<M>[]> {
      const k = o.k ?? 4;
      const fetchK = o.fetchK ?? Math.max(k * 4, 20);
      const lambda = o.lambda ?? 0.5;
      const results = await remote.queryByVector(vector, {
        k: fetchK,
        filter: o.filter && typeof o.filter !== 'function' && !isPlainEqFilter(o.filter) ? o.filter : undefined,
        includeVectors: true,
      });
      const candidates = results
        .filter((r) => {
          const rec = { id: r.id, vector: r.vector ?? new Float32Array(remote.dimensions), content: r.content, metadata: r.metadata };
          return matchesFilter(rec, o.filter) && passesPrincipals(rec.metadata, o.principals);
        })
        .map((r) => ({
          id: r.id,
          vector: r.vector ?? new Float32Array(remote.dimensions),
          baseScore: r.score ?? 0,
        }));
      const picked = mmr(vector, candidates, k, lambda);
      const byId = new Map(results.map((r) => [r.id, r]));
      return picked
        .map((s) => {
          const r = byId.get(s.id);
          if (!r) return null;
          return {
            record: {
              id: r.id,
              vector: r.vector ?? new Float32Array(remote.dimensions),
              content: r.content,
              metadata: r.metadata,
            } as VectorRecord<M>,
            score: s.score,
          };
        })
        .filter((x): x is ScoredVectorRecord<M> => x !== null);
    },
    async delete(ids) {
      await remote.delete(ids);
    },
    async count() {
      if (remote.count) return remote.count();
      return -1;
    },
    close() {
      remote.close?.();
    },
  };
  return store;
}

function isPlainEqFilter(f: unknown): boolean {
  if (!f || typeof f !== 'object') return false;
  for (const v of Object.values(f as Record<string, unknown>)) {
    if (typeof v === 'object' && v !== null) return false;
  }
  return true;
}

// Local re-export to keep adapter contained.
export type { DocumentInterface };
