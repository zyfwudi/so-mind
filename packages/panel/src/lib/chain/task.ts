import type { MemoryPlan } from '../../api/sched';
import { type ChainGraph, KIND_META, sourcesOf } from './graph';
import { sourceOf } from './read';

/** A task reads at most this many memories unless its chain says otherwise. Matches the scheduler. */
export const TASK_K = 20;
export const TASK_BUDGET = 8000;

const isSource = (n: { kind: keyof typeof KIND_META }) => KIND_META[n.kind].category === 'source';

/**
 * A saved read chain as the memory a task reads through: every source linked into a Recall, plus
 * every persona or project description handed over whole, with the first Recall's count and the
 * first Inject's budget. The chain's id and name ride along so the card can say where it came from.
 * A copy, not a link: changing the chain later does not change tasks that already took it.
 */
export function chainToMemoryPlan(chain: ChainGraph): MemoryPlan {
  const recall = chain.nodes.find((n) => n.kind === 'recall');
  const inject = chain.nodes.find((n) => n.kind === 'inject');
  const feedsRecall = new Set(
    chain.nodes
      .filter((n) => n.kind === 'recall')
      .flatMap((r) => sourcesOf(chain, r.id).map((s) => s.id)),
  );
  const toInject = new Set(
    chain.edges
      .filter((e) => chain.nodes.find((n) => n.id === e.to)?.kind === 'inject')
      .map((e) => e.from),
  );
  const seen = new Set<string>();
  const sources: MemoryPlan['sources'] = [];
  for (const n of [...chain.nodes].sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (!isSource(n)) continue;
    if (!feedsRecall.has(n.id) && !toInject.has(n.id)) continue; // a source that goes nowhere is not read
    const s = sourceOf(n);
    if (!s) continue;
    const key = JSON.stringify(s);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(
      (n.kind === 'document' && n.name
        ? { ...s, name: n.name }
        : s) as MemoryPlan['sources'][number],
    );
  }
  return {
    sources,
    k: recall?.k ?? TASK_K,
    budget: inject?.budget ?? TASK_BUDGET,
    chain: { id: chain.id, name: chain.name },
  };
}

/** How many of a chain's sources are about this project. */
const aboutProject = (chain: ChainGraph, key: string): number =>
  chain.nodes.filter(
    (n) =>
      (n.kind === 'workspace' || n.kind === 'project' || n.kind === 'project-docs') &&
      n.ref === key,
  ).length;

/**
 * The saved chain that fits a project best, by plain rules: the one with the most sources about
 * it, the most recently saved on a tie. Undefined when no chain mentions the project, so the
 * caller falls back to the default instead of guessing.
 */
export function suggestChain(
  workspaceKey: string | undefined,
  chains: readonly ChainGraph[],
): ChainGraph | undefined {
  if (!workspaceKey) return undefined;
  const scored = chains
    .map((c) => ({ c, n: aboutProject(c, workspaceKey) }))
    .filter((x) => x.n > 0 && chainToMemoryPlan(x.c).sources.length > 0)
    .sort((a, b) => b.n - a.n || b.c.updatedAt - a.c.updatedAt);
  return scored[0]?.c;
}
