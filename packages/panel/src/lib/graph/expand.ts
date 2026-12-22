import type { DocBlocks, NoteGraph } from '../../api/types';

/** Edge kinds. Links are what people wrote; the other two are the document's own structure. */
export const EDGE = { link: 0, child: 1, next: 2 } as const;

/** Node kinds beyond the three the server sends. */
export const BLOCK = 3;

export interface ExpandedGraph {
  nodes: Array<{
    id: string;
    title: string;
    /** 0 note, 1 document, 2 missing, 3 block of an expanded document. */
    kind: number;
    draft: boolean;
    folder: string;
    /** Document a block belongs to (its graph id); undefined for ordinary nodes. */
    doc?: string;
    /** Title of that document, for a block's hover card. */
    docTitle?: string;
    /** Chunk index inside `doc`. */
    index?: number;
    /** Memory id that opens the document at this chunk. */
    memoryId?: string;
    blocks?: number;
    expandable?: boolean;
  }>;
  /** Flat `[a, b, ...]` node indexes, with one kind per pair. */
  edges: number[];
  edgeKind: number[];
}

const KIND_OF = { note: 0, doc: 1, missing: 2 } as const;

/**
 * Build the graph to draw. Collapsed documents are one node. An expanded one is replaced
 * by its blocks, tied to each other by `child` (heading to sub-heading) and `next`
 * (reading order) edges; a link written in block `fromBlock`, or pointing at `toBlock`,
 * attaches to that block, and falls back to the document's first block when the block is
 * unknown. A link between two expanded documents therefore joins the exact blocks.
 */
export function expandGraph(g: NoteGraph, open: ReadonlyMap<string, DocBlocks>): ExpandedGraph {
  const nodes: ExpandedGraph['nodes'] = [];
  const first = new Map<string, number>();
  const blockAt = new Map<string, number[]>();
  for (const n of g.nodes) {
    const expanded = open.get(n.id);
    if (expanded && expanded.blocks.length > 0) {
      const at: number[] = [];
      for (const b of expanded.blocks) {
        at[b.index] = nodes.length;
        nodes.push({
          id: `${n.id}#${b.index}`,
          title: b.title,
          kind: BLOCK,
          draft: n.draft,
          folder: n.folder,
          doc: n.id,
          docTitle: n.title,
          index: b.index,
          ...(b.memoryId ? { memoryId: b.memoryId } : {}),
        });
      }
      blockAt.set(n.id, at);
      first.set(n.id, at[0] ?? nodes.length - 1);
      continue;
    }
    first.set(n.id, nodes.length);
    nodes.push({
      id: n.id,
      title: n.title,
      kind: KIND_OF[n.type],
      draft: n.draft,
      folder: n.folder,
      ...(n.blocks ? { blocks: n.blocks } : {}),
      ...(n.expandable ? { expandable: true } : {}),
    });
  }

  const edges: number[] = [];
  const edgeKind: number[] = [];
  const seen = new Set<number>();
  const add = (a: number, b: number, kind: number) => {
    if (a === b) return;
    // One edge per unordered pair and kind. The key packs both indexes (up to 16M nodes) and
    // the kind into one safe integer, so de-duplicating 200k links allocates no strings.
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = (lo * 16_777_216 + hi) * 4 + kind;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(a, b);
    edgeKind.push(kind);
  };

  // Structure of every expanded document.
  for (const [id, doc] of open) {
    const at = blockAt.get(id);
    if (!at) continue;
    for (const b of doc.blocks) {
      const self = at[b.index];
      if (self === undefined) continue;
      if (b.parent >= 0) add(at[b.parent] as number, self, EDGE.child);
      if (b.index > 0) add(at[b.index - 1] as number, self, EDGE.next);
    }
  }

  // Links, attached to blocks where both the block and the expansion are known.
  const endpoint = (id: string, block: number | undefined): number | undefined => {
    const at = blockAt.get(id);
    if (!at) return first.get(id);
    return block !== undefined && at[block] !== undefined ? at[block] : first.get(id);
  };
  for (const e of g.edges) {
    const a = endpoint(e.from, e.fromBlock);
    const b = endpoint(e.to, e.toBlock);
    if (a !== undefined && b !== undefined) add(a, b, EDGE.link);
  }
  return { nodes, edges, edgeKind };
}

/** Rest length multiplier for a layout link: structure holds a document together, links reach out. */
export function edgeScale(kind: ArrayLike<number>): Float32Array {
  const out = new Float32Array(kind.length);
  for (let i = 0; i < kind.length; i++) {
    out[i] = kind[i] === EDGE.link ? 1 : kind[i] === EDGE.child ? 0.45 : 0.6;
  }
  return out;
}
