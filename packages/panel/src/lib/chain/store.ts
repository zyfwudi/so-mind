import type { MemoryLayer } from '../../api/types';
import {
  type ChainGraph,
  type ChainNode,
  KIND_META,
  type NodeKind,
  canConnect,
  emptyChain,
  isWholeKind,
} from './graph';

const KEY = 'so-mind.chains';
const VERSION = 4;

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const browserStore = (): Store | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Nodes that only a collection's workflow chart has; a saved chain never holds one. */
const CHART_ONLY: ReadonlySet<NodeKind> = new Set(['chain', 'task', 'doer']);

const LAYERS: readonly MemoryLayer[] = ['L0', 'L1', 'L2'];

const intIn = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined;

function cleanSections(v: unknown): string[][] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter((p): p is unknown[] => Array.isArray(p))
    .map((p) => p.filter((h): h is string => typeof h === 'string' && h.length > 0))
    .filter((p) => p.length > 0);
  return out.length > 0 ? out : undefined;
}

function cleanNode(v: unknown): ChainNode | undefined {
  if (!isRecord(v) || typeof v.id !== 'string' || !v.id) return undefined;
  const kind = (Object.keys(KIND_META) as NodeKind[]).find(
    (k) => k === v.kind && !CHART_ONLY.has(k),
  );
  if (!kind) return undefined;
  if (typeof v.x !== 'number' || typeof v.y !== 'number') return undefined;
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return undefined;
  const layers = Array.isArray(v.layers)
    ? LAYERS.filter((l) => (v.layers as unknown[]).includes(l))
    : undefined;
  const sections = cleanSections(v.sections);
  const k = intIn(v.k, 1, 100);
  const budget = intIn(v.budget, 1, 100_000);
  return {
    id: v.id,
    kind,
    x: v.x,
    y: v.y,
    ...(typeof v.ref === 'string' ? { ref: v.ref } : {}),
    ...(kind === 'workspace' && layers ? { layers } : {}),
    // Only a persona or a project description has a mode; anything else is always found by the query.
    ...(isWholeKind(kind) && (v.mode === 'inject' || v.mode === 'recall') ? { mode: v.mode } : {}),
    ...(kind === 'document' && typeof v.name === 'string' ? { name: v.name.slice(0, 200) } : {}),
    ...(kind === 'document' && sections ? { sections } : {}),
    ...(kind === 'recall' && typeof v.query === 'string' ? { query: v.query.slice(0, 500) } : {}),
    ...(kind === 'recall' && k !== undefined ? { k } : {}),
    ...(kind === 'inject' && budget !== undefined ? { budget } : {}),
  };
}

/** Most chains kept; a runaway value is cut here rather than filling the browser's storage. */
export const MAX_CHAINS = 50;

/**
 * Whatever came out of storage, made into a chain the page can trust. Nodes that are not
 * recognised are dropped, and a link survives only if it would be allowed today, so a stale or
 * hand-edited value can never produce a loop or a link the rules forbid. A chain with no id gets
 * one, so a value saved before chains had ids still opens.
 */
export function sanitizeChain(raw: unknown): ChainGraph {
  if (!isRecord(raw)) return emptyChain();
  const seen = new Set<string>();
  const nodes: ChainNode[] = [];
  for (const n of Array.isArray(raw.nodes) ? raw.nodes : []) {
    const node = cleanNode(n);
    if (node && !seen.has(node.id)) {
      seen.add(node.id);
      nodes.push(node);
    }
  }
  const fresh = emptyChain();
  const graph: ChainGraph = {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 80) : fresh.id,
    name:
      typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : fresh.name,
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
        ? raw.updatedAt
        : 0,
    nodes,
    edges: [],
  };
  for (const e of Array.isArray(raw.edges) ? raw.edges : []) {
    if (!isRecord(e) || typeof e.from !== 'string' || typeof e.to !== 'string') continue;
    if (canConnect(graph, e.from, e.to).ok) {
      graph.edges.push({
        id: typeof e.id === 'string' && e.id ? e.id : `${e.from}>${e.to}`,
        from: e.from,
        to: e.to,
      });
    }
  }
  return graph;
}

/**
 * Every saved chain. Earlier versions kept one chain (v3), a write and a read chain side by side
 * (v2) or one write chain (v1): the read chain of v2 and the single chain of v3 become the first
 * entry, and a write chain is dropped.
 */
function readSaved(store: Store | undefined): unknown[] {
  const text = (store?.getItem(KEY) ?? store?.getItem('so-memory.chains'));
  if (!text) return [];
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) return [];
  if (parsed.v === VERSION) return Array.isArray(parsed.chains) ? parsed.chains : [];
  if (parsed.v === 3 && parsed.chain !== undefined) return [parsed.chain];
  if (parsed.v === 2 && isRecord(parsed.chains) && parsed.chains.read !== undefined) {
    return [parsed.chains.read];
  }
  return [];
}

/**
 * The saved chains, newest first. Ids are made unique (two chains cannot share an address), and
 * an unreadable value gives an empty list rather than an error.
 */
export function listChains(store: Store | undefined = browserStore()): ChainGraph[] {
  try {
    const seen = new Set<string>();
    const out: ChainGraph[] = [];
    for (const raw of readSaved(store).slice(0, MAX_CHAINS)) {
      const g = sanitizeChain(raw);
      if (seen.has(g.id)) g.id = emptyChain().id;
      seen.add(g.id);
      out.push(g);
    }
    // A chain never saved with a time (migrated from an older format) stays in its saved order.
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export function loadChain(
  id: string,
  store: Store | undefined = browserStore(),
): ChainGraph | undefined {
  return listChains(store).find((c) => c.id === id);
}

function writeAll(chains: readonly ChainGraph[], store: Store): boolean {
  try {
    store.setItem(KEY, JSON.stringify({ v: VERSION, chains }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Save one chain, replacing the one with the same id or adding it. Stamps `updatedAt`, so the
 * list shows the last one you touched first. Returns the saved chain, or undefined when storage
 * is missing, full or blocked, or the limit is reached.
 */
export function saveChain(
  g: ChainGraph,
  store: Store | undefined = browserStore(),
  now: number = Date.now(),
): ChainGraph | undefined {
  if (!store) return undefined;
  const next = { ...g, updatedAt: now };
  const rest = listChains(store).filter((c) => c.id !== g.id);
  if (rest.length >= MAX_CHAINS) return undefined;
  return writeAll([next, ...rest], store) ? next : undefined;
}

/** A copy under a new id and name, saved. */
export function duplicateChain(
  id: string,
  store: Store | undefined = browserStore(),
  now: number = Date.now(),
): ChainGraph | undefined {
  const src = loadChain(id, store);
  if (!src) return undefined;
  const copy: ChainGraph = {
    ...structuredClone(src),
    id: emptyChain().id,
    name: `${src.name} copy`.slice(0, 80),
  };
  return saveChain(copy, store, now);
}

export function removeChain(id: string, store: Store | undefined = browserStore()): boolean {
  if (!store) return false;
  return writeAll(
    listChains(store).filter((c) => c.id !== id),
    store,
  );
}

export function clearSavedChains(store: Store | undefined = browserStore()): void {
  try {
    store?.removeItem(KEY);
    store?.removeItem('so-memory.chains');
  } catch {
    // Nothing to clear when storage is blocked.
  }
}
