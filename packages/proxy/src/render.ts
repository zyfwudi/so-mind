import { type AssembledContext, renderInjectionParts } from '@so-mind/agent';
import type { InjectionPlan } from './protocol/types.js';

/**
 * Split an `AssembledContext` (from `AgentMemory.assembleContext` — already
 * token-budgeted, reference-degraded and explainable) into a layered
 * `InjectionPlan`: durable items → the stable system prefix, dynamic recall →
 * the per-turn tail. Delegates the stable/dynamic split + rendering to the
 * shared `renderInjectionParts` (one source of truth across shells), then maps
 * the two blocks onto the proxy's protocol-facing `InjectionPlan`. The split is
 * what protects the upstream KV cache — per-turn recall stays OUT of the
 * cache-hot system prefix (see `protocol/types.ts#InjectionPlan`).
 */
export function renderInjection(assembled: AssembledContext): InjectionPlan {
  const { stablePrefix, dynamicContext } = renderInjectionParts(assembled);
  return { stablePrefix, dynamicContext };
}
