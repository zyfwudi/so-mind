import type { ListMemoriesQuery, MemoryItem, MemoryPage } from '../../api/types';

/** The server returns at most this many rows per request. */
const PAGE = 200;
/** A guard against a store that keeps reporting a larger total than it returns. */
const MAX_ROWS = 20_000;

export type List = (q: ListMemoriesQuery) => Promise<MemoryPage>;

/** Every row a query matches, page by page. Stops early on an empty page. */
export async function listAll(list: List, q: ListMemoriesQuery): Promise<MemoryItem[]> {
  const out: MemoryItem[] = [];
  while (out.length < MAX_ROWS) {
    const page = await list({ ...q, offset: out.length, limit: PAGE });
    out.push(...page.items);
    if (page.items.length === 0 || out.length >= page.total) break;
  }
  return out;
}
