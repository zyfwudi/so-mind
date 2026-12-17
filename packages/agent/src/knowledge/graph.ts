import { titleKey } from '../notes/parse.js';

/** GitHub-style heading slug, so `#design-notes` finds "Design Notes". CJK is kept as is. */
export function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      // One hyphen per space, like GitHub: "Drag & drop" -> "drag--drop", not collapsed.
      .replace(/\s/g, '-')
  );
}

/**
 * The chunk an anchor points at, given each chunk's heading path in reading order.
 * Prefers the chunk that *is* that heading (its path ends with it); otherwise the first
 * chunk beneath it. A heading matches as written or as a slug. Undefined when nothing
 * matches, in which case the link simply lands on the document.
 */
export function resolveAnchor(
  paths: readonly (readonly string[])[],
  anchor: string,
): number | undefined {
  const wanted = titleKey(anchor);
  const wantedSlug = slug(anchor);
  if (!wanted) return undefined;
  const same = (heading: string) => titleKey(heading) === wanted || slug(heading) === wantedSlug;
  for (let i = 0; i < paths.length; i++) {
    const last = paths[i]?.at(-1);
    if (last !== undefined && same(last)) return i;
  }
  for (let i = 0; i < paths.length; i++) {
    if (paths[i]?.some(same)) return i;
  }
  return undefined;
}

/**
 * For each chunk, the chunk that is its parent heading, or -1 when it hangs straight off
 * the document: the nearest earlier chunk whose path is the longest proper prefix of its
 * own. Linear in chunks times depth, so a thousand-section document costs nothing.
 */
export function structureParents(paths: readonly (readonly string[])[]): number[] {
  const latest = new Map<string, number>();
  const parents: number[] = [];
  // Joined with a character no heading contains, so ["a b"] and ["a", "b"] cannot collide.
  const key = (p: readonly string[], len: number) => p.slice(0, len).join('\u0001');
  paths.forEach((path, i) => {
    let parent = -1;
    for (let len = path.length - 1; len >= 1; len--) {
      const at = latest.get(key(path, len));
      if (at !== undefined) {
        parent = at;
        break;
      }
    }
    parents.push(parent);
    if (path.length > 0) latest.set(key(path, path.length), i);
  });
  return parents;
}

// Box-drawing (U+2500-257F) and block elements (U+2580-259F), plus ASCII frame characters:
// a line made only of these is a diagram, not prose.
const DRAWING = /[─-▟|]/gu;
const FRAME_ONLY = /^[\s\-_=*#`~<>/\\.:'"()[\]{}+]*$/u;

/**
 * The first line of a chunk that says something: not a fence, not a heading marker on its
 * own, not a line of drawing characters, and with at least two letters or digits. Cut to
 * `max` characters. Undefined when the chunk is only a diagram or markup.
 */
export function gist(text: string, max = 24): string | undefined {
  for (const raw of text.split('\n')) {
    const line = raw
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[\s>*+-]+/, '')
      .replace(DRAWING, ' ')
      .replace(/\s+/g, ' ')
      // A table cell or a repeated phrase says the same thing twice; once is enough.
      .replace(/((.)(?!\2).{1,}?)(?:\s*\1){2,}/gu, '$1')
      .trim();
    if (!line || FRAME_ONLY.test(line)) continue;
    if ((line.match(/[\p{L}\p{N}]/gu) ?? []).length < 2) continue;
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  }
  return undefined;
}

/**
 * A name for every chunk of a document, in reading order. A chunk is named by its heading;
 * when a long section was cut into several chunks that share one heading, the later ones
 * add what they say ("Heading · first words") so they can be told apart. A chunk that is
 * only a diagram says so. Two chunks that still collide get a number, so names are unique.
 */
export function blockLabels(
  paths: readonly (readonly string[])[],
  texts: readonly string[],
): string[] {
  const used = new Map<string, number>();
  const seenHeading = new Map<string, number>();
  return paths.map((path, i) => {
    const heading = (path.at(-1) ?? '').slice(0, 80);
    const key = path.join('\u0001');
    const nth = (seenHeading.get(key) ?? 0) + 1;
    seenHeading.set(key, nth);
    let label: string;
    if (!heading) {
      label = gist(texts[i] ?? '') ?? `Part ${i + 1}`;
    } else if (nth === 1) {
      label = heading;
    } else {
      label = `${heading} · ${gist(texts[i] ?? '') ?? '(diagram)'}`;
    }
    const n = (used.get(label) ?? 0) + 1;
    used.set(label, n);
    return n === 1 ? label : `${label} (${n})`;
  });
}

export interface NeighbourNode {
  id: string;
}
export interface NeighbourEdge {
  from: string;
  to: string;
}

/**
 * The part of a graph within `depth` links of `start`, following links in either
 * direction, breadth first. At most `max` nodes are kept: when a ring would overflow it,
 * the nodes with the most links of their own are kept first, since a hub says more about
 * where `start` sits than a leaf does. Edges are kept only between kept nodes. `truncated`
 * says whether anything was left out, so the page can tell the reader.
 */
export function neighbourhood<N extends NeighbourNode & { links: number }>(
  nodes: readonly N[],
  edges: readonly NeighbourEdge[],
  start: string,
  depth: number,
  max = 60,
): { nodes: N[]; edges: NeighbourEdge[]; depth: number; truncated: boolean } | undefined {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (!byId.has(start)) return undefined;
  const next = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    const list = next.get(a);
    if (list) list.push(b);
    else next.set(a, [b]);
  };
  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    link(e.from, e.to);
    link(e.to, e.from);
  }
  const keep = new Set<string>([start]);
  let ring = [start];
  let reached = 0;
  let truncated = false;
  for (let d = 1; d <= Math.max(1, Math.trunc(depth)) && ring.length > 0; d++) {
    const found = new Set<string>();
    for (const id of ring) for (const n of next.get(id) ?? []) if (!keep.has(n)) found.add(n);
    const room = max - keep.size;
    const picked = [...found]
      .sort((a, b) => (byId.get(b)?.links ?? 0) - (byId.get(a)?.links ?? 0) || a.localeCompare(b))
      .slice(0, Math.max(room, 0));
    if (picked.length < found.size) truncated = true;
    for (const n of picked) keep.add(n);
    if (picked.length > 0) reached = d;
    ring = picked;
    if (keep.size >= max) {
      // Anything beyond this ring is left out.
      if ([...ring].some((id) => (next.get(id) ?? []).some((n) => !keep.has(n)))) truncated = true;
      break;
    }
  }
  return {
    nodes: [...keep].map((id) => byId.get(id) as N),
    edges: edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    depth: reached,
    truncated,
  };
}
