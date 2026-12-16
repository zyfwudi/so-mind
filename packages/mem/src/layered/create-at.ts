import { createMemoryAt, type Memory } from '../memory.js';
import type { Embedder } from '../rag/embeddings/types.js';
import type { MemoryStore, MemoryStoreOptions } from '../storage/index.js';
import { LayeredMemory, createLayeredMemory, type LayeredMemoryOptions } from './layered-memory.js';

/**
 * Single-directory assembly of a `LayeredMemory` plus its kernel + store.
 * Mirrors `createMemoryAt`: hand it a `dir` (or explicit paths / backend
 * overrides via `MemoryStoreOptions`) and an embedder, and it wires the
 * combined store, the kernel `Memory`, and the layered view in one call.
 *
 *   const { layered, memory, store } = await createLayeredMemoryAt({
 *     dir: '/data/mem', embedder,
 *   });
 *   await layered.remember({ content: '...', layer: 'L0' });
 *   store.close();
 *
 * `embedder` is optional, exactly as in `createMemoryAt`: omit it for the
 * vectorless lane (fts + graph + lesson), where no `vec_*` tables are created
 * and the vector route is absent at both ends.
 *
 * Backend override: pass `vectorStore` (e.g. `wrapRemote(...)`) / `fts` through
 * `MemoryStoreOptions` to swap the default SQLite backend for a remote one.
 */
export async function createLayeredMemoryAt<
  M extends Record<string, unknown> = Record<string, unknown>,
>(
  opts: MemoryStoreOptions & {
    embedder?: Embedder;
    layered?: LayeredMemoryOptions;
    memory?: Parameters<typeof createMemoryAt<M>>[0]['memory'];
  },
): Promise<{ layered: LayeredMemory<M>; memory: Memory<M>; store: MemoryStore }> {
  const { layered: layeredOpts, ...rest } = opts;
  const { memory, store } = await createMemoryAt<M>(rest);
  return { layered: createLayeredMemory<M>(memory, layeredOpts), memory, store };
}
