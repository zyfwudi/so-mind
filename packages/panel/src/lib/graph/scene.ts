import type { NoteGraph } from '../../api/types';
import { BLOCK, type ExpandedGraph, expandGraph } from './expand';

/** Flat, index-addressed view of a graph: everything the renderer touches is a typed array. */
export interface Scene {
  n: number;
  ids: string[];
  titles: string[];
  lower: string[];
  /** 0 note, 1 document, 2 missing, 3 block of an expanded document. */
  kind: Uint8Array;
  draft: Uint8Array;
  /** Index into `groupNames`, ordered biggest group first. */
  group: Uint16Array;
  groupNames: string[];
  groupSize: number[];
  /** Edges touching each node, of every kind. */
  degree: Uint32Array;
  /** World radius of each node. */
  radius: Float32Array;
  maxRadius: number;
  /** `[a0, b0, a1, b1, ...]` */
  edges: Int32Array;
  /** 0 link, 1 heading to sub-heading, 2 reading order: see `EDGE`. */
  edgeKind: Uint8Array;
  /** CSR adjacency: neighbours of i are `adj[adjStart[i] .. adjStart[i + 1]]`. */
  adjStart: Uint32Array;
  adj: Int32Array;
  indexOf: Map<string, number>;
  /** For a block: the document it belongs to (its graph id). */
  doc: Array<string | undefined>;
  docTitles: Array<string | undefined>;
  /** For a block: its chunk index in the document; -1 otherwise. */
  blockIndex: Int32Array;
  /** Memory id that opens the document at this node's chunk. */
  memoryIds: Array<string | undefined>;
  /** A collapsed document that can be opened into its blocks. */
  expandable: Uint8Array;
  /** Chunks a collapsed document holds. */
  blocks: Uint32Array;
}

export const KIND = { note: 0, doc: 1, missing: 2, block: BLOCK } as const;

/** Top-level folder of a node; unfiled nodes share one group. */
export const groupKey = (folder: string): string => folder.split('/')[0] || '';

/** World radius of a node: grows with its edges, bounded so a hub does not swallow its neighbours. */
export const BASE_RADIUS = 3.2;
export function radiusOf(kind: number, degree: number, expandable: boolean): number {
  if (kind === BLOCK) return 2.4 + Math.min(5, Math.sqrt(degree) * 1.3);
  return BASE_RADIUS + Math.min(8, Math.sqrt(degree) * 2.1) + (expandable ? 1.5 : 0);
}

/** The scene for a graph with nothing opened: one node per note and per document. */
export function buildScene(g: NoteGraph): Scene {
  return sceneFrom(expandGraph(g, new Map()));
}

export function sceneFrom(x: ExpandedGraph): Scene {
  const n = x.nodes.length;
  const ids = new Array<string>(n);
  const titles = new Array<string>(n);
  const lower = new Array<string>(n);
  const kind = new Uint8Array(n);
  const draft = new Uint8Array(n);
  const doc = new Array<string | undefined>(n);
  const docTitles = new Array<string | undefined>(n);
  const blockIndex = new Int32Array(n).fill(-1);
  const memoryIds = new Array<string | undefined>(n);
  const expandable = new Uint8Array(n);
  const blocks = new Uint32Array(n);
  const indexOf = new Map<string, number>();
  const folders = new Array<string>(n);
  const counts = new Map<string, number>();
  x.nodes.forEach((node, i) => {
    ids[i] = node.id;
    titles[i] = node.title;
    lower[i] = node.title.toLowerCase();
    kind[i] = node.kind;
    draft[i] = node.draft ? 1 : 0;
    doc[i] = node.doc;
    docTitles[i] = node.docTitle;
    if (node.index !== undefined) blockIndex[i] = node.index;
    memoryIds[i] = node.memoryId;
    expandable[i] = node.expandable ? 1 : 0;
    blocks[i] = node.blocks ?? 0;
    indexOf.set(node.id, i);
    const k = groupKey(node.folder);
    folders[i] = k;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  });

  // Biggest real folder gets group 0, so it gets the most recognisable shade. Unfiled nodes
  // are the default, not a choice the author made, so they rank last whatever their count.
  const order = [...counts].sort(
    (a, b) => Number(a[0] === '') - Number(b[0] === '') || b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const slot = new Map(order.map(([name], i) => [name, i]));
  const group = new Uint16Array(n);
  for (let i = 0; i < n; i++) group[i] = Math.min(slot.get(folders[i] as string) ?? 0, 65535);

  const edges = Int32Array.from(x.edges);
  const edgeKind = Uint8Array.from(x.edgeKind);
  const m = edges.length >> 1;
  const degree = new Uint32Array(n);
  for (let e = 0; e < m; e++) {
    degree[edges[2 * e] as number]++;
    degree[edges[2 * e + 1] as number]++;
  }
  const adjStart = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) adjStart[i + 1] = (adjStart[i] as number) + (degree[i] as number);
  const fill = adjStart.slice(0, n);
  const adj = new Int32Array(m * 2);
  for (let e = 0; e < m; e++) {
    const a = edges[2 * e] as number;
    const b = edges[2 * e + 1] as number;
    adj[(fill[a] as number)++] = b;
    adj[(fill[b] as number)++] = a;
  }
  const radius = new Float32Array(n);
  let maxRadius = BASE_RADIUS;
  for (let i = 0; i < n; i++) {
    radius[i] = radiusOf(kind[i] as number, degree[i] as number, expandable[i] === 1);
    if ((radius[i] as number) > maxRadius) maxRadius = radius[i] as number;
  }

  return {
    n,
    ids,
    titles,
    lower,
    kind,
    draft,
    group,
    groupNames: order.map(([name]) => name),
    groupSize: order.map(([, c]) => c),
    degree,
    radius,
    maxRadius,
    edges,
    edgeKind,
    adjStart,
    adj,
    indexOf,
    doc,
    docTitles,
    blockIndex,
    memoryIds,
    expandable,
    blocks,
  };
}

/** Which nodes are drawn. Hidden nodes keep their place in the layout, so toggling is instant. */
export function visibility(
  s: Scene,
  opts: { kinds: ReadonlySet<number>; orphans: boolean; hiddenGroups: ReadonlySet<number> },
): Uint8Array {
  const v = new Uint8Array(s.n);
  for (let i = 0; i < s.n; i++) {
    // A block belongs to its document, so it is shown whenever documents are.
    const k = s.kind[i] === KIND.block ? KIND.doc : (s.kind[i] as number);
    v[i] =
      opts.kinds.has(k) &&
      (opts.orphans || (s.degree[i] as number) > 0) &&
      !opts.hiddenGroups.has(s.group[i] as number)
        ? 1
        : 0;
  }
  return v;
}

/** Indexes whose title contains `q`, case-insensitively, best (most connected) first. */
export function search(s: Scene, q: string, visible: Uint8Array, limit = 5000): number[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  const hits: number[] = [];
  for (let i = 0; i < s.n && hits.length < limit; i++) {
    if (visible[i] && (s.lower[i] as string).includes(needle)) hits.push(i);
  }
  return hits.sort((a, b) => (s.degree[b] as number) - (s.degree[a] as number) || a - b);
}

/**
 * Grey for a folder, by rank. The panel is monochrome, so folders are told apart by
 * lightness (darkest = biggest folder) and the legend; hue is left to a future theme.
 */
export function groupShade(rank: number, total: number, dark: boolean): string {
  const steps = Math.min(total, 6);
  const t = steps <= 1 ? 0 : Math.min(rank, steps - 1) / (steps - 1);
  // Light theme: 12% → 62% lightness. Dark theme runs the other way.
  const l = dark ? 92 - t * 52 : 12 + t * 50;
  return `hsl(0 0% ${l.toFixed(0)}%)`;
}

const KEY = 'so-mind.graph.positions.v1';
/** Beyond this the layout is cheap to redo and a localStorage blob would be too big. */
export const MAX_SAVED = 4000;

/** Positions saved from the last visit, keyed by memory id. */
export function loadPositions(): Map<string, [number, number]> {
  try {
    const raw = (localStorage.getItem(KEY) ?? localStorage.getItem('so-memory.graph.positions.v1'));
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as Record<string, [number, number]>;
    return new Map(Object.entries(parsed));
  } catch {
    return new Map();
  }
}

/**
 * Remember where nodes ended up. An opened document is saved as the centre of its blocks
 * under the document's own id, so closing it and reloading puts it back where it was; its
 * blocks are not saved. Positions of nodes not in this scene are kept, so opening one
 * document does not make the layout forget every other one.
 */
export function savePositions(s: Scene, pos: Float32Array): void {
  if (s.n === 0 || s.n > MAX_SAVED) return;
  const out: Record<string, [number, number]> = Object.fromEntries(loadPositions());
  const centre = new Map<string, [number, number, number]>();
  for (let i = 0; i < s.n; i++) {
    const x = pos[2 * i] as number;
    const y = pos[2 * i + 1] as number;
    const d = s.doc[i];
    if (d) {
      const c = centre.get(d) ?? [0, 0, 0];
      c[0] += x;
      c[1] += y;
      c[2]++;
      centre.set(d, c);
    } else {
      out[s.ids[i] as string] = [Math.round(x), Math.round(y)];
    }
  }
  for (const [id, c] of centre) out[id] = [Math.round(c[0] / c[2]), Math.round(c[1] / c[2])];
  // Bounded: if the store has grown far past one scene, drop what this scene does not know.
  const keys = Object.keys(out);
  if (keys.length > MAX_SAVED * 2) {
    const keep = new Set([...s.ids, ...centre.keys()]);
    for (const k of keys) if (!keep.has(k)) delete out[k];
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(out));
  } catch {
    // Quota or private mode: positions just are not remembered.
  }
}

/**
 * Positions for a scene that differs from the previous one only by which documents are
 * open. Nodes that survive keep their place; a document's blocks spread on a small spiral
 * around where the document was; a document that closed lands on the centre of its blocks.
 * Returns how hot the layout should start: warm when something new appeared, cool otherwise.
 */
export function carryPositions(
  prev: Scene,
  prevPos: Float32Array,
  next: Scene,
): { pos: Float32Array; alpha: number } {
  const pos = new Float32Array(next.n * 2);
  const centre = new Map<string, [number, number, number]>();
  for (let i = 0; i < prev.n; i++) {
    const d = prev.doc[i];
    if (!d) continue;
    const c = centre.get(d) ?? [0, 0, 0];
    c[0] += prevPos[2 * i] as number;
    c[1] += prevPos[2 * i + 1] as number;
    c[2]++;
    centre.set(d, c);
  }
  const known = new Uint8Array(next.n);
  let fresh = 0;
  for (let i = 0; i < next.n; i++) {
    const was = prev.indexOf.get(next.ids[i] as string);
    if (was !== undefined) {
      pos[2 * i] = prevPos[2 * was] as number;
      pos[2 * i + 1] = prevPos[2 * was + 1] as number;
      known[i] = 1;
      continue;
    }
    let bx: number | undefined;
    let by: number | undefined;
    const d = next.doc[i];
    if (d) {
      const at = prev.indexOf.get(d);
      if (at !== undefined) {
        bx = prevPos[2 * at] as number;
        by = prevPos[2 * at + 1] as number;
      }
    } else {
      const c = centre.get(next.ids[i] as string);
      if (c) {
        bx = c[0] / c[2];
        by = c[1] / c[2];
      }
    }
    if (bx === undefined || by === undefined) continue;
    const k = Math.max(next.blockIndex[i] as number, 0);
    const r = 16 * Math.sqrt(k + 1);
    const a = k * 2.399963229728653;
    pos[2 * i] = bx + r * Math.cos(a);
    pos[2 * i + 1] = by + r * Math.sin(a);
    known[i] = 1;
    fresh++;
  }
  // Anything still unplaced goes next to a placed neighbour, or the origin.
  let jitter = 1;
  for (let i = 0; i < next.n; i++) {
    if (known[i]) continue;
    let sx = 0;
    let sy = 0;
    let c = 0;
    for (let k = next.adjStart[i] as number; k < (next.adjStart[i + 1] as number); k++) {
      const j = next.adj[k] as number;
      if (known[j]) {
        sx += pos[2 * j] as number;
        sy += pos[2 * j + 1] as number;
        c++;
      }
    }
    jitter = (Math.imul(jitter, 1103515245) + 12345) >>> 0;
    const a = (jitter / 4294967296) * Math.PI * 2;
    pos[2 * i] = (c ? sx / c : 0) + Math.cos(a) * 40;
    pos[2 * i + 1] = (c ? sy / c : 0) + Math.sin(a) * 40;
    fresh++;
  }
  return { pos, alpha: fresh > 0 ? 0.35 : 0.08 };
}

/**
 * Starting positions: saved ones where known, new nodes next to their saved neighbours,
 * the rest on a spiral. `alpha` is how hot the layout should start: cold if everything
 * was saved, warm if some nodes are new, hot from scratch.
 */
export function seed(
  s: Scene,
  saved: Map<string, [number, number]>,
): { pos?: Float32Array; alpha: number } {
  if (saved.size === 0 || s.n === 0) return { alpha: 1 };
  const pos = new Float32Array(s.n * 2);
  const known = new Uint8Array(s.n);
  let have = 0;
  for (let i = 0; i < s.n; i++) {
    const p = saved.get(s.ids[i] as string);
    if (p) {
      pos[2 * i] = p[0];
      pos[2 * i + 1] = p[1];
      known[i] = 1;
      have++;
    }
  }
  if (have === 0) return { alpha: 1 };
  let jitter = 1;
  for (let i = 0; i < s.n; i++) {
    if (known[i]) continue;
    let sx = 0;
    let sy = 0;
    let c = 0;
    for (let k = s.adjStart[i] as number; k < (s.adjStart[i + 1] as number); k++) {
      const j = s.adj[k] as number;
      if (known[j]) {
        sx += pos[2 * j] as number;
        sy += pos[2 * j + 1] as number;
        c++;
      }
    }
    jitter = (Math.imul(jitter, 1103515245) + 12345) >>> 0;
    const a = (jitter / 4294967296) * Math.PI * 2;
    pos[2 * i] = (c ? sx / c : 0) + Math.cos(a) * 40;
    pos[2 * i + 1] = (c ? sy / c : 0) + Math.sin(a) * 40;
  }
  return { pos, alpha: have === s.n ? 0.02 : 0.3 };
}
