import type { Embedder } from './types.js';

export interface BatchingOptions {
  batchSize?: number;
  concurrency?: number;
  retries?: number;
  retryDelayMs?: number;
}

const DEFAULT_BATCH = 64;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_MS = 500;

async function retry<T>(fn: () => Promise<T>, max: number, delayMs: number): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= max; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === max) break;
      await new Promise((r) => setTimeout(r, delayMs * 2 ** attempt));
    }
  }
  throw lastErr;
}

async function pMap<I, O>(
  items: I[],
  concurrency: number,
  fn: (it: I, idx: number) => Promise<O>,
): Promise<O[]> {
  const out: O[] = new Array(items.length);
  let cursor = 0;
  const workers: Promise<void>[] = [];
  for (let w = 0; w < Math.min(concurrency, items.length); w++) {
    workers.push(
      (async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= items.length) return;
          out[idx] = await fn(items[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return out;
}

/**
 * Slice `embedDocuments` into bounded-size batches, run them in parallel up
 * to `concurrency`, and retry transient failures with exponential backoff.
 *
 * Pure wrapper — does not change the provider's reported dimensions or name.
 * Compose freely with `withInputCleaning`.
 */
export function withBatching(provider: Embedder, opts: BatchingOptions = {}): Embedder {
  const batchSize = opts.batchSize ?? DEFAULT_BATCH;
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const retries = opts.retries ?? DEFAULT_RETRIES;
  const retryMs = opts.retryDelayMs ?? DEFAULT_RETRY_MS;

  const wrapped: Embedder = Object.create(provider);
  wrapped.embedDocuments = async (texts) => {
    if (texts.length === 0) return [];
    const batches: string[][] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      batches.push(texts.slice(i, i + batchSize));
    }
    const results = await pMap(batches, concurrency, (batch) =>
      retry(() => provider.embedDocuments(batch), retries, retryMs),
    );
    return results.flat();
  };
  wrapped.embedQuery = async (text) => retry(() => provider.embedQuery(text), retries, retryMs);
  return wrapped;
}
