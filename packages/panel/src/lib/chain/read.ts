import type {
  InjectionItem,
  InjectionPreview,
  InjectionSettings,
  MemoryLayer,
  RecallHit,
  RecallRequest,
  RecallResponse,
  RecallSource,
} from '../../api/types';
import {
  type ChainGraph,
  type ChainNode,
  DEFAULT_BUDGET,
  DEFAULT_K,
  KIND_META,
  isWholeKind,
  modeOfNode,
  sourcesOf,
  topoOrder,
  upstreamOf,
} from './graph';
import { refLabel } from './plan';

const ALL_LAYERS: readonly MemoryLayer[] = ['L0', 'L1', 'L2'];

/** The source one node stands for, or undefined when it is not chosen yet. */
export function sourceOf(n: ChainNode): RecallSource | undefined {
  switch (n.kind) {
    case 'lessons':
      return { type: 'lessons' };
    case 'persona':
      return { type: 'persona' };
    case 'workspace': {
      if (n.ref === undefined) return undefined;
      const layers =
        n.layers && n.layers.length > 0 && n.layers.length < ALL_LAYERS.length
          ? n.layers
          : undefined;
      return { type: 'workspace', workspace: n.ref, ...(layers ? { layers } : {}) };
    }
    case 'document':
      if (n.ref === undefined) return undefined;
      return {
        type: 'document',
        docId: n.ref,
        ...(n.sections && n.sections.length > 0 ? { sections: n.sections } : {}),
      };
    // A description and the instruction files belong to a named project, never to "no project".
    case 'project':
    case 'project-docs':
      return n.ref ? { type: n.kind, workspace: n.ref } : undefined;
    default:
      return undefined;
  }
}

/** One Recall node's request: the sources linked into it, in a fixed order the hits' indexes refer to. */
export interface RecallStep {
  id: string;
  /** The source nodes behind `request.sources`, same order. */
  sources: ChainNode[];
  request: RecallRequest;
}

/**
 * One read, shown under one node: an Inject with everything linked into it, or a Recall that
 * feeds nothing. `wholes` are handed over whole; `recalls` are searched by their query.
 */
export interface ReadStep {
  outId: string;
  recalls: RecallStep[];
  wholes: ChainNode[];
  budget: number;
}

/** Everything a read chain would ask for, in run order. */
export function planRead(g: ChainGraph): ReadStep[] {
  const order = topoOrder(g) ?? [];
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const recallStep = (r: ChainNode): RecallStep => {
    const sources = sourcesOf(g, r.id).filter((n) => sourceOf(n) !== undefined);
    return {
      id: r.id,
      sources,
      request: {
        query: (r.query ?? '').trim(),
        k: r.k ?? DEFAULT_K,
        sources: sources.map((n) => sourceOf(n) as RecallSource),
      },
    };
  };

  const fed = new Set<string>();
  const steps: ReadStep[] = [];
  for (const id of order) {
    const inject = nodes.get(id);
    if (inject?.kind !== 'inject') continue;
    const up = upstreamOf(g, inject.id);
    const recalls = up.filter((n) => n.kind === 'recall');
    for (const r of recalls) fed.add(r.id);
    steps.push({
      outId: inject.id,
      recalls: recalls.map(recallStep),
      wholes: up.filter((n) => isWholeKind(n.kind) && modeOfNode(n) === 'inject'),
      budget: inject.budget ?? DEFAULT_BUDGET,
    });
  }
  for (const id of order) {
    const r = nodes.get(id);
    if (r?.kind === 'recall' && !fed.has(r.id)) {
      steps.push({ outId: r.id, recalls: [recallStep(r)], wholes: [], budget: DEFAULT_BUDGET });
    }
  }
  return steps;
}

/** One memory handed over whole, and the node that stands for it. */
export interface WholeHit {
  item: InjectionItem;
  from: ChainNode;
}

export interface ReadHit {
  hit: RecallHit;
  /** The source node it came from, when the server said which. */
  from?: ChainNode;
  /** Whether it fits what is left of the token budget when hits are packed best-first. */
  injected: boolean;
}

export interface ReadResult {
  /** What is handed over whole, every turn. It is charged against the budget first. */
  whole: WholeHit[];
  /** What the query found. */
  hits: ReadHit[];
  /** Tokens the whole items and the injected hits add up to. */
  used: number;
  budget: number;
  /** Per source node: how many memories it contributed, and how many of those were injected. */
  perSource: Array<{ node: ChainNode; found: number; injected: number }>;
}

/**
 * Pack hits best-first into the token budget, the way an injection would: a hit that does not
 * fit is skipped (a smaller one behind it may still), and nothing is cut in half.
 */
export function packHits(hits: readonly RecallHit[], budget: number): Set<string> {
  const taken = new Set<string>();
  let left = Math.max(0, budget);
  for (const h of [...hits].sort((a, b) => b.score - a.score)) {
    if (h.tokenCount <= left) {
      taken.add(h.id);
      left -= h.tokenCount;
    }
  }
  return taken;
}

export interface WholeResult {
  node: ChainNode;
  items: InjectionItem[];
}
export interface RecallResult {
  step: RecallStep;
  res: RecallResponse;
}

/**
 * Join what came back to the nodes that asked for it, and decide what would be injected. The
 * whole items take their tokens first; the hits share what is left. A memory both found by the
 * query and handed over whole is listed once, as whole.
 */
export function explainRead(
  step: ReadStep,
  wholeResults: readonly WholeResult[],
  recallResults: readonly RecallResult[],
): ReadResult {
  const whole: WholeHit[] = wholeResults.flatMap((w) =>
    w.items.map((item) => ({ item, from: w.node })),
  );
  const wholeIds = new Set(whole.map((w) => w.item.id));
  const wholeTokens = whole.reduce((n, w) => n + w.item.tokenCount, 0);

  // One entry per memory across all recalls; the better score wins, and `from` is read per recall.
  const merged = new Map<string, { hit: RecallHit; from?: ChainNode }>();
  for (const { step: rs, res } of recallResults) {
    for (const hit of res.hits) {
      if (wholeIds.has(hit.id)) continue;
      const from = hit.matched ? rs.sources[hit.matched.index] : undefined;
      const prior = merged.get(hit.id);
      if (!prior || hit.score > prior.hit.score)
        merged.set(hit.id, { hit, ...(from ? { from } : {}) });
    }
  }
  const taken = packHits(
    [...merged.values()].map((m) => m.hit),
    step.budget - wholeTokens,
  );
  const hits: ReadHit[] = [...merged.values()]
    .sort((a, b) => b.hit.score - a.hit.score)
    .map((m) => ({ ...m, injected: taken.has(m.hit.id) }));
  const used =
    wholeTokens + hits.filter((h) => h.injected).reduce((n, h) => n + h.hit.tokenCount, 0);

  const nodes = new Map<string, ChainNode>();
  for (const w of wholeResults) nodes.set(w.node.id, w.node);
  for (const r of recallResults) for (const n of r.step.sources) nodes.set(n.id, n);
  const perSource = [...nodes.values()].map((node) => {
    const wholeMine = whole.filter((w) => w.from.id === node.id);
    const hitsMine = hits.filter((h) => h.from?.id === node.id);
    return {
      node,
      found: wholeMine.length + hitsMine.length,
      injected: wholeMine.length + hitsMine.filter((h) => h.injected).length,
    };
  });
  return { whole, hits, used, budget: step.budget, perSource };
}

/** A short line for a source node, used in lists and in the run summary. */
export function sourceLabel(n: ChainNode): string {
  switch (n.kind) {
    case 'persona':
      return 'Persona';
    case 'lessons':
      return 'Lessons';
    case 'project':
      return `Project description · ${refLabel(n)}`;
    case 'project-docs':
      return `Project files · ${refLabel(n)}`;
    case 'document': {
      const part =
        n.sections && n.sections.length > 0
          ? ` › ${n.sections.map((s) => s.join(' › ')).join(', ')}`
          : '';
      return `${n.name ?? refLabel(n)}${part}`;
    }
    case 'workspace': {
      const layers =
        n.layers && n.layers.length > 0 && n.layers.length < ALL_LAYERS.length
          ? ` ${n.layers.join('/')}`
          : '';
      return `${refLabel(n)}${layers}`;
    }
    default:
      return `${KIND_META[n.kind].label} ${refLabel(n)}`;
  }
}

export interface ReadApi {
  recall(req: RecallRequest): Promise<RecallResponse>;
  /** What an agent in `workspace` is handed whole, trying `trial` instead of the saved setting. */
  injection(workspace: string | undefined, trial: InjectionSettings): Promise<InjectionPreview>;
}

export type RunState = 'idle' | 'running' | 'ok' | 'error' | 'skipped';

/** How one node stands during a try-run; the node a result is shown under also carries it. */
export interface NodeRun {
  state: RunState;
  message?: string;
  result?: ReadResult;
}

export type ReadRun = Map<string, NodeRun>;

/** A persona is asked for with the project held back, and a project description the other way round. */
function wholeRequest(n: ChainNode): { workspace: string | undefined; trial: InjectionSettings } {
  return n.kind === 'persona'
    ? { workspace: undefined, trial: { persona: 'inject', project: 'recall' } }
    : { workspace: n.ref, trial: { persona: 'recall', project: 'inject' } };
}

const tokensOf = (items: readonly InjectionItem[]) => items.reduce((n, i) => n + i.tokenCount, 0);

/**
 * Run every read once. A failure stops that read, marks its result node as failed and whatever
 * else it was waiting on as skipped; the next read still runs.
 */
export async function runRead(
  g: ChainGraph,
  api: ReadApi,
  onProgress?: (id: string, run: NodeRun) => void,
): Promise<ReadRun> {
  const out: ReadRun = new Map();
  const set = (id: string, v: NodeRun) => {
    out.set(id, v);
    onProgress?.(id, v);
  };
  for (const step of planRead(g)) {
    const waiting = [...step.recalls.map((r) => r.id), ...step.wholes.map((w) => w.id)].filter(
      (id) => id !== step.outId,
    );
    for (const id of [...waiting, step.outId]) set(id, { state: 'running' });
    try {
      const [wholeResults, recallResults] = await Promise.all([
        Promise.all(
          step.wholes.map(async (node): Promise<WholeResult> => {
            const { workspace, trial } = wholeRequest(node);
            return { node, items: (await api.injection(workspace, trial)).items };
          }),
        ),
        Promise.all(
          step.recalls.map(
            async (rs): Promise<RecallResult> => ({ step: rs, res: await api.recall(rs.request) }),
          ),
        ),
      ]);
      const result = explainRead(step, wholeResults, recallResults);
      for (const r of recallResults) {
        if (r.step.id !== step.outId)
          set(r.step.id, { state: 'ok', message: `${r.res.hits.length} found` });
      }
      for (const w of wholeResults) {
        if (w.node.id !== step.outId) {
          set(w.node.id, {
            state: 'ok',
            message:
              w.items.length === 0 ? 'Nothing to hand over.' : `${tokensOf(w.items)} tokens, whole`,
          });
        }
      }
      const injectedHits = result.hits.filter((h) => h.injected).length;
      set(step.outId, {
        state: 'ok',
        result,
        message: `${result.whole.length} whole, ${result.hits.length} found, ${injectedHits} injected (${result.used}/${result.budget} tokens)`,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      for (const id of waiting) set(id, { state: 'skipped', message: 'The read did not finish.' });
      set(step.outId, { state: 'error', message });
    }
  }
  return out;
}

/** What is wrong with a read chain as a whole, or undefined. */
export function readIssue(g: ChainGraph): string | undefined {
  const steps = planRead(g);
  if (steps.length === 0) return 'Add a Recall or an Inject and link a source into it.';
  for (const s of steps) {
    if (s.recalls.length === 0 && s.wholes.length === 0)
      return 'Link a source or a Recall into the Inject.';
    if (s.recalls.some((r) => (r.request.sources?.length ?? 0) === 0)) {
      return 'Link at least one source into each Recall.';
    }
  }
  return undefined;
}
