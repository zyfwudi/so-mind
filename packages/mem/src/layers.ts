/**
 * Layered memory — reserved metadata contract.
 *
 * The kernel does not enforce a schema on memory metadata; it only reserves
 * two fields and gives them meaning across the retrieval, drill-down, and
 * (later) router-weighting paths:
 *
 *   - `layer`      — which conceptual layer a document belongs to:
 *                    'L0' evidence (raw, never rewritten),
 *                    'L1' belief (facts merged across sessions, updated in place),
 *                    'L2' projection (persona / project profile over beliefs).
 *                    Absent = treated as 'L0'.
 *
 *   - `sourceIds`  — pointer array to the evidence a document rests on.
 *                    Single-directional (L2 → L1/L0, L1 → L0). Used by
 *                    `Memory.drillDown()` to walk back to evidence, and stamped
 *                    by `Memory.remember` from `RememberInput.sourceIds` so every
 *                    caller gets the provenance chain, not just `LayeredMemory`.
 *
 * Recall does NOT filter by layer by default. `layer` only ever applies to the
 * `episodic` track; an explicit `layers` option is a debug switch. The way a
 * belief stands in for its raw evidence is `preferDerived` (a post-filter), not
 * a layer restriction.
 *
 * Both fields are optional. Existing corpora continue to work unchanged.
 */

export type MemoryLayer = 'L0' | 'L1' | 'L2';

export const MEMORY_LAYER_METADATA_KEY = 'layer' as const;
export const MEMORY_SOURCE_IDS_METADATA_KEY = 'sourceIds' as const;

export function readLayer(metadata: Record<string, unknown> | undefined): MemoryLayer {
  const v = metadata?.[MEMORY_LAYER_METADATA_KEY];
  return v === 'L1' || v === 'L2' ? v : 'L0';
}

export function readSourceIds(metadata: Record<string, unknown> | undefined): string[] {
  const v = metadata?.[MEMORY_SOURCE_IDS_METADATA_KEY];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.length > 0);
}
