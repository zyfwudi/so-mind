import type { InjectionMode, MemoryLayer } from '../../api/types';

/**
 * What a chain holds. Sources feed a Recall (found by the query) or, for the two that are handed
 * over whole, an Inject directly. A Recall feeds an Inject.
 */
export type NodeKind =
  | 'workspace'
  | 'document'
  | 'lessons'
  | 'project-docs'
  | 'persona'
  | 'project'
  | 'recall'
  | 'inject'
  // Only on a collection's workflow chart. Each task is three nodes: the memory chain it reads
  // through, the task itself, and who does it. A task waits for another by linking the other's
  // `doer` to its own `chain`.
  | 'chain'
  | 'task'
  | 'doer';
export type NodeCategory = 'source' | 'step' | 'output';

export const NODE_W = 208;
export const NODE_H = 76;

export const DEFAULT_K = 8;
export const DEFAULT_BUDGET = 1200;

export const KIND_META: Record<
  NodeKind,
  { category: NodeCategory; label: string; hint: string; hasInput: boolean; hasOutput: boolean }
> = {
  workspace: {
    category: 'source',
    label: 'Project memory',
    hint: "One project's conversation memory. Pick which layers to read. Found by the query.",
    hasInput: false,
    hasOutput: true,
  },
  document: {
    category: 'source',
    label: 'Document',
    hint: 'One imported document, or only some of its sections. Found by the query.',
    hasInput: false,
    hasOutput: true,
  },
  lessons: {
    category: 'source',
    label: 'Lessons',
    hint: 'Reusable experience drawn from your sessions. Only there when the query finds it.',
    hasInput: false,
    hasOutput: true,
  },
  'project-docs': {
    category: 'source',
    label: 'Project files',
    hint: 'CLAUDE.md and AGENTS.md as last read from the project. Found by the query.',
    hasInput: false,
    hasOutput: true,
  },
  persona: {
    category: 'source',
    label: 'Persona',
    hint: 'Who you are: the distilled persona and the profiles you wrote. Handed over whole by default.',
    hasInput: false,
    hasOutput: true,
  },
  project: {
    category: 'source',
    label: 'Project description',
    hint: 'What the project is. Handed over whole to an agent working in that same project by default.',
    hasInput: false,
    hasOutput: true,
  },
  recall: {
    category: 'step',
    label: 'Recall',
    hint: 'Searches only the sources linked in, with the query below, and ranks them together.',
    hasInput: true,
    hasOutput: true,
  },
  inject: {
    category: 'output',
    label: 'Inject',
    hint: 'What would go into the agent: what is handed over whole, then the best hits that fit the token budget.',
    hasInput: true,
    hasOutput: false,
  },
  chain: {
    category: 'source',
    label: 'Memory chain',
    hint: 'The memory this task reads through. Click to choose one of your saved chains.',
    hasInput: true,
    hasOutput: true,
  },
  task: {
    category: 'step',
    label: 'Task',
    hint: 'One task of a collection: its project, what it waits for, and removing it.',
    hasInput: true,
    hasOutput: true,
  },
  doer: {
    category: 'output',
    label: 'Does the work',
    hint: 'Who carries the task out. Link it to the memory chain of a later task to make that one wait.',
    hasInput: true,
    hasOutput: true,
  },
};

/** The two kinds that can be handed over whole. The others are only ever found by the query. */
export type WholeKind = 'persona' | 'project';
export const WHOLE_KINDS: readonly WholeKind[] = ['persona', 'project'];
export const isWholeKind = (k: NodeKind): k is WholeKind => k === 'persona' || k === 'project';

/** Kinds that name a project (or a document) and so need `ref` before they can run. */
const NEEDS_REF: ReadonlySet<NodeKind> = new Set([
  'workspace',
  'document',
  'project',
  'project-docs',
]);

export interface ChainNode {
  id: string;
  kind: NodeKind;
  x: number;
  y: number;
  /**
   * Project key or document id. `''` is a real project (sessions recorded without one);
   * `undefined` means not chosen yet.
   */
  ref?: string;
  /** `workspace`: which layers to draw from. Omitted → all. */
  layers?: MemoryLayer[];
  /** `document`: its display name, kept so the node still reads if the list is not loaded. */
  name?: string;
  /** `document`: heading paths to draw from. Omitted → the whole document. */
  sections?: string[][];
  /** `persona` / `project`: handed over whole (`inject`, the default) or found by the query (`recall`). */
  mode?: InjectionMode;
  /** `recall`: the query to try, and how many hits to keep. */
  query?: string;
  k?: number;
  /** `inject`: token budget the hits must fit. */
  budget?: number;
}

/** How a persona or project node reaches the agent. Every other kind is found by the query. */
export const modeOfNode = (n: Pick<ChainNode, 'kind' | 'mode'>): InjectionMode =>
  isWholeKind(n.kind) ? (n.mode ?? 'inject') : 'recall';

/** Which kinds a node may feed. A whole-capable node feeds Inject when handed over whole, Recall otherwise. */
export function nextKinds(n: Pick<ChainNode, 'kind' | 'mode'>): readonly NodeKind[] {
  if (n.kind === 'recall') return ['inject'];
  if (n.kind === 'inject') return [];
  return modeOfNode(n) === 'inject' ? ['inject'] : ['recall'];
}

export interface ChainEdge {
  id: string;
  from: string;
  to: string;
}

export interface ChainGraph {
  /** Stable across renames; the list and the editor's address use it. */
  id: string;
  name: string;
  /** Milliseconds since the epoch, set when it is saved. Orders the list. */
  updatedAt: number;
  nodes: ChainNode[];
  edges: ChainEdge[];
}

export const NEW_CHAIN_ID_PREFIX = 'chain';

export const emptyChain = (name = 'Untitled chain'): ChainGraph => ({
  id: newId(NEW_CHAIN_ID_PREFIX),
  name,
  updatedAt: 0,
  nodes: [],
  edges: [],
});

let seq = 0;
export const newId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function newNode(kind: NodeKind, x: number, y: number, ref?: string): ChainNode {
  return {
    id: newId('n'),
    kind,
    x,
    y,
    ...(ref !== undefined ? { ref } : {}),
    ...(kind === 'recall' ? { query: '', k: DEFAULT_K } : {}),
    ...(kind === 'inject' ? { budget: DEFAULT_BUDGET } : {}),
  };
}

const byId = (g: ChainGraph) => new Map(g.nodes.map((n) => [n.id, n]));

/** Nodes reachable from `from` by following edges forward, `from` included. */
function reachable(g: ChainGraph, from: string): Set<string> {
  const seen = new Set([from]);
  const stack = [from];
  while (stack.length) {
    const cur = stack.pop() as string;
    for (const e of g.edges) {
      if (e.from === cur && !seen.has(e.to)) {
        seen.add(e.to);
        stack.push(e.to);
      }
    }
  }
  return seen;
}

export type Connect = { ok: true } | { ok: false; reason: string };

/** Whether `from → to` may be added. The reason is shown to the user, so it says what to do. */
export function canConnect(g: ChainGraph, from: string, to: string): Connect {
  const nodes = byId(g);
  const a = nodes.get(from);
  const b = nodes.get(to);
  if (!a || !b) return { ok: false, reason: 'Unknown node.' };
  if (from === to) return { ok: false, reason: 'A node cannot feed itself.' };
  if (g.edges.some((e) => e.from === from && e.to === to)) {
    return { ok: false, reason: 'These two nodes are already linked.' };
  }
  if (!KIND_META[a.kind].hasOutput) {
    return { ok: false, reason: `${KIND_META[a.kind].label} is an end point and has no output.` };
  }
  const next = nextKinds(a);
  if (!next.includes(b.kind)) {
    const allowed = next.map((k) => KIND_META[k].label).join(' or ');
    const why =
      isWholeKind(a.kind) && modeOfNode(a) === 'inject'
        ? ' It is handed over whole; set it to Recall to have the query find it.'
        : isWholeKind(a.kind)
          ? ' It is found by the query; set it to Inject to hand it over whole.'
          : '';
    return { ok: false, reason: `${KIND_META[a.kind].label} can only feed ${allowed}.${why}` };
  }
  if (reachable(g, to).has(from)) return { ok: false, reason: 'That link would make a loop.' };
  return { ok: true };
}

/**
 * The graph without the links its nodes no longer allow. Changing how a persona or a project
 * description reaches the agent changes where it may link to, so its old links go; `dropped`
 * says which, so the page can tell the person instead of doing it silently.
 */
export function dropInvalidEdges(g: ChainGraph): { graph: ChainGraph; dropped: ChainEdge[] } {
  const nodes = byId(g);
  const keep: ChainEdge[] = [];
  const dropped: ChainEdge[] = [];
  for (const e of g.edges) {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (a && b && nextKinds(a).includes(b.kind)) keep.push(e);
    else dropped.push(e);
  }
  return dropped.length === 0 ? { graph: g, dropped } : { graph: { ...g, edges: keep }, dropped };
}

/** Node ids in run order, inputs before the nodes they feed; `undefined` if the graph has a loop. */
export function topoOrder(g: ChainGraph): string[] | undefined {
  const indeg = new Map(g.nodes.map((n) => [n.id, 0]));
  for (const e of g.edges) indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  const queue = g.nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const out: string[] = [];
  while (queue.length) {
    const id = queue.shift() as string;
    out.push(id);
    for (const e of g.edges) {
      if (e.from !== id) continue;
      const left = (indeg.get(e.to) ?? 0) - 1;
      indeg.set(e.to, left);
      if (left === 0) queue.push(e.to);
    }
  }
  return out.length === g.nodes.length ? out : undefined;
}

export const upstreamOf = (g: ChainGraph, id: string): ChainNode[] => {
  const nodes = byId(g);
  return g.edges
    .filter((e) => e.to === id)
    .map((e) => nodes.get(e.from))
    .filter((n): n is ChainNode => n !== undefined);
};

/** Every source node that feeds `id`, however many steps away. */
export function sourcesOf(g: ChainGraph, id: string): ChainNode[] {
  const seen = new Set<string>();
  const out: ChainNode[] = [];
  const walk = (cur: string) => {
    for (const n of upstreamOf(g, cur)) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      if (KIND_META[n.kind].category === 'source') out.push(n);
      else walk(n.id);
    }
  };
  walk(id);
  return out;
}

/** What is wrong with one node, or `undefined` when it is ready to run. */
export function nodeIssue(g: ChainGraph, n: ChainNode): string | undefined {
  const meta = KIND_META[n.kind];
  if (NEEDS_REF.has(n.kind) && n.ref === undefined) {
    return n.kind === 'document' ? 'Pick a document.' : 'Pick a project.';
  }
  if (meta.hasInput && upstreamOf(g, n.id).length === 0) return 'Needs an input link.';
  if (n.kind === 'recall' && !(n.query ?? '').trim()) return 'Write a query to try.';
  if (n.kind === 'workspace' && n.layers && n.layers.length === 0)
    return 'Pick at least one layer.';
  // A source with nowhere to go is not an error, but it will not be read: say so.
  if (meta.category === 'source' && !g.edges.some((e) => e.from === n.id)) {
    return modeOfNode(n) === 'inject' ? 'Link it to Inject.' : 'Link it to a Recall.';
  }
  return undefined;
}

/** All node problems keyed by node id, plus a graph-level one if the graph is empty or loops. */
export function chainIssues(g: ChainGraph): { nodes: Map<string, string>; graph?: string } {
  const nodes = new Map<string, string>();
  for (const n of g.nodes) {
    const issue = nodeIssue(g, n);
    if (issue) nodes.set(n.id, issue);
  }
  if (g.nodes.length === 0) return { nodes, graph: 'Add a node to start.' };
  if (!g.nodes.some((n) => n.kind === 'recall' || n.kind === 'inject')) {
    return { nodes, graph: 'Add a Recall or an Inject and link a source into it.' };
  }
  if (!topoOrder(g)) return { nodes, graph: 'The chain has a loop.' };
  return { nodes };
}

const COL = NODE_W + 56;

/**
 * The usual shape, left to right. Your persona and the project description are handed over whole;
 * a project's memory, a document and your lessons are searched by the query.
 */
export function templateChain(workspace?: string): ChainGraph {
  const ref = workspace !== undefined ? { ref: workspace } : {};
  const nodes: ChainNode[] = [
    { id: 't_persona', kind: 'persona', x: 32, y: 24, mode: 'inject' },
    { id: 't_project', kind: 'project', x: 32, y: 124, mode: 'inject', ...ref },
    { id: 't_ws', kind: 'workspace', x: 32, y: 224, ...ref },
    { id: 't_doc', kind: 'document', x: 32, y: 324 },
    { id: 't_lessons', kind: 'lessons', x: 32, y: 424 },
    { id: 't_recall', kind: 'recall', x: 32 + COL, y: 324, query: '', k: DEFAULT_K },
    { id: 't_inject', kind: 'inject', x: 32 + COL * 2, y: 224, budget: DEFAULT_BUDGET },
  ];
  const edge = (from: string, to: string): ChainEdge => ({ id: `${from}>${to}`, from, to });
  return {
    ...emptyChain('Full example'),
    nodes,
    edges: [
      edge('t_persona', 't_inject'),
      edge('t_project', 't_inject'),
      edge('t_ws', 't_recall'),
      edge('t_doc', 't_recall'),
      edge('t_lessons', 't_recall'),
      edge('t_recall', 't_inject'),
    ],
  };
}

/**
 * The chain a new one starts from, and what "Reset to default" goes back to: your persona is
 * handed over whole on every turn, and the query searches the project's conversation memory and
 * your lessons. `workspace` is the project to start with, or none (then it is left to choose).
 */
export function defaultChain(workspace?: string): ChainGraph {
  const ref = workspace !== undefined ? { ref: workspace } : {};
  const nodes: ChainNode[] = [
    { id: 'd_persona', kind: 'persona', x: 32, y: 40, mode: 'inject' },
    { id: 'd_ws', kind: 'workspace', x: 32, y: 160, ...ref },
    { id: 'd_lessons', kind: 'lessons', x: 32, y: 260 },
    { id: 'd_recall', kind: 'recall', x: 32 + COL, y: 210, query: '', k: DEFAULT_K },
    { id: 'd_inject', kind: 'inject', x: 32 + COL * 2, y: 120, budget: DEFAULT_BUDGET },
  ];
  const edge = (from: string, to: string): ChainEdge => ({ id: `${from}>${to}`, from, to });
  return {
    ...emptyChain('Default'),
    nodes,
    edges: [
      edge('d_persona', 'd_inject'),
      edge('d_ws', 'd_recall'),
      edge('d_lessons', 'd_recall'),
      edge('d_recall', 'd_inject'),
    ],
  };
}
