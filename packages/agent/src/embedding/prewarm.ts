import type { Embedder } from '@so-memory/mem';

/**
 * An embedder that can embed a whole batch up front and serve later
 * `embedDocuments` calls from that result.
 *
 * Why it exists: the kernel's `Memory.remember` hands the embedder one document
 * at a time, so a provider's `withBatching` (batchSize / concurrency) never sees
 * more than one text and bulk ingestion degrades to one serial request per
 * memory. `prewarm` lets a bulk caller push every text through the underlying
 * batching embedder once; the per-memory `remember` calls then hit the cache.
 * A cache miss falls through to the wrapped embedder, so correctness never
 * depends on the prewarm covering the exact text the store ends up embedding.
 */
export interface PrewarmEmbedder extends Embedder {
  /** Embed `texts` in one batched pass and cache them for `embedDocuments`. */
  prewarm(texts: string[]): Promise<void>;
  /** Drop the cache — call when the bulk write finishes so vectors don't pile up. */
  clearPrewarm(): void;
}

export function isPrewarmEmbedder(e: Embedder | undefined): e is PrewarmEmbedder {
  return typeof (e as PrewarmEmbedder | undefined)?.prewarm === 'function';
}

export function withPrewarm(provider: Embedder): PrewarmEmbedder {
  const cache = new Map<string, Float32Array>();
  const wrapped = Object.create(provider) as PrewarmEmbedder;

  wrapped.prewarm = async (texts) => {
    const todo = [...new Set(texts)].filter((t) => !cache.has(t));
    if (todo.length === 0) return;
    const vectors = await provider.embedDocuments(todo);
    todo.forEach((t, i) => {
      cache.set(t, vectors[i] as Float32Array);
    });
  };

  wrapped.clearPrewarm = () => cache.clear();

  wrapped.embedDocuments = async (texts) => {
    const miss = [...new Set(texts)].filter((t) => !cache.has(t));
    if (miss.length === texts.length) return provider.embedDocuments(texts);
    if (miss.length > 0) {
      const vectors = await provider.embedDocuments(miss);
      const fresh = new Map(miss.map((t, i) => [t, vectors[i] as Float32Array]));
      return texts.map((t) => (cache.get(t) ?? fresh.get(t)) as Float32Array);
    }
    return texts.map((t) => cache.get(t) as Float32Array);
  };

  return wrapped;
}
