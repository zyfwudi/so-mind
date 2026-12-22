import { type ChainGraph, type ChainNode, KIND_META, type NodeKind } from './graph';

export interface ChainSummary {
  /** Handed over whole on every turn: sources linked straight to an Inject. */
  whole: string[];
  /** Found by the query: sources linked to a Recall. */
  searched: string[];
  recalls: number;
}

/** "Persona", or "Lessons ×2" when the same kind appears more than once. */
function names(nodes: readonly ChainNode[]): string[] {
  const by = new Map<NodeKind, number>();
  for (const n of nodes) by.set(n.kind, (by.get(n.kind) ?? 0) + 1);
  return [...by].map(([k, c]) => (c > 1 ? `${KIND_META[k].label} ×${c}` : KIND_META[k].label));
}

/**
 * How a chain reaches the agent, in a line for the list: what is handed over whole and what the
 * query searches. A source that goes nowhere is in neither, since it is not read.
 */
export function chainSummary(g: ChainGraph): ChainSummary {
  const kindOf = new Map(g.nodes.map((n) => [n.id, n.kind]));
  const toInject = new Set(g.edges.filter((e) => kindOf.get(e.to) === 'inject').map((e) => e.from));
  const toRecall = new Set(g.edges.filter((e) => kindOf.get(e.to) === 'recall').map((e) => e.from));
  const source = (n: ChainNode) => KIND_META[n.kind].category === 'source';
  return {
    whole: names(g.nodes.filter((n) => source(n) && toInject.has(n.id))),
    searched: names(g.nodes.filter((n) => source(n) && toRecall.has(n.id))),
    recalls: g.nodes.filter((n) => n.kind === 'recall').length,
  };
}
