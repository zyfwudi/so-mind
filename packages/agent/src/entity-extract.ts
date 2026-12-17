import {
  ENTITY_STOP_WORDS,
  ENTITY_TOKEN_RE,
  nodeIdFor,
  type EdgeUpsertInput,
  type NodeUpsertInput,
} from '@so-memory/mem';
import type { EntityExtractor } from './agent-memory.js';

/**
 * Zero-dependency heuristic entity extractor for the graph arm.
 *
 * Uses the common entity-extraction heuristic (quoted phrases +
 * capitalized/acronym tokens minus stop words) but reuses the kernel's
 * `ENTITY_TOKEN_RE` + `ENTITY_STOP_WORDS` so ingest-side extraction and
 * query-side routing share the exact same notion of an entity — the graph the
 * ingest side builds is queried by the same tokens the router derives. Two
 * things the basic heuristic lacks:
 *   1. co-occurrence `related_to` edges between the most salient entities in
 *      the same content → feeds the kernel's graph_expand arm.
 *   2. alias normalization (lowercase + naive singular/plural) → recall via a
 *      differently-cased or pluralized mention still hits the node.
 *
 * No LLM, deterministic, reproducible — the benchmark's no-embedder lane.
 */

const QUOTED_RE = /"([^"]+)"/g;

/**
 * Cap on how many of a memory's entities get pairwise co-occurrence edges.
 * Long documents (multi-turn sessions) yield dozens of entities; full pairwise
 * linking is O(n²) per memory AND semantically noisy (every entity ends up
 * linked to every other). We keep edges among the top-K most frequent — the
 * salient recurring entities — which is where co-occurrence actually signals a
 * relationship. All entities still become nodes.
 */
const DEFAULT_EDGE_ENTITY_CAP = 12;

export interface HeuristicExtractorOptions {
  /** Max entities (by in-content frequency) that get co-occurrence edges. */
  edgeEntityCap?: number;
}

/** Lowercase + naive singular/plural variants for cross-mention recall. */
function aliasesFor(name: string): string[] {
  const lower = name.toLowerCase();
  const aliases = new Set<string>([lower]);
  if (lower.endsWith('ies')) aliases.add(`${lower.slice(0, -3)}y`);
  else if (lower.endsWith('es')) aliases.add(lower.slice(0, -2));
  else if (lower.endsWith('s')) aliases.add(lower.slice(0, -1));
  else aliases.add(`${lower}s`);
  aliases.delete(name); // keep aliases distinct from the canonical name
  return [...aliases];
}

interface EntityHit {
  /** First surface form seen (canonical node name). */
  surface: string;
  /** Occurrences in this content — used to rank for edge selection. */
  count: number;
}

/**
 * Collect distinct entities from one piece of content, keyed case-insensitively.
 * The graph derives a node id from the lowercased name (`nodeIdFor`), so `LT`
 * and `Lt` are the same node — dedup on the lowercase key, keep the first
 * surface form, and tally occurrences so callers can rank by salience.
 */
function collectEntities(content: string): EntityHit[] {
  const byKey = new Map<string, EntityHit>();
  const add = (surface: string): void => {
    const key = surface.trim().toLowerCase();
    if (key.length === 0) return;
    const hit = byKey.get(key);
    if (hit) hit.count++;
    else byKey.set(key, { surface, count: 1 });
  };

  for (const m of content.matchAll(QUOTED_RE)) {
    const phrase = m[1].trim();
    if (phrase.length > 0) add(phrase);
  }

  // ENTITY_TOKEN_RE is a shared /g regex; reset lastIndex before reuse.
  ENTITY_TOKEN_RE.lastIndex = 0;
  for (const m of content.matchAll(ENTITY_TOKEN_RE)) {
    const token = m[1];
    if (!ENTITY_STOP_WORDS.has(token)) add(token);
  }

  return [...byKey.values()];
}

/**
 * Co-occurrence strength from how often the rarer entity appears: a pair seen
 * once is a weak link, repeated mentions a stronger one. Capped below 1 because
 * co-occurrence never states the relation outright.
 */
function cooccurrenceWeight(a: number, b: number): number {
  return Math.round(Math.min(0.9, 0.2 + 0.1 * Math.min(a, b)) * 1000) / 1000;
}

/**
 * Build a heuristic `EntityExtractor`. See module docs; `edgeEntityCap` bounds
 * the pairwise co-occurrence to the top-K most frequent entities per memory.
 */
export function createHeuristicEntityExtractor(
  opts: HeuristicExtractorOptions = {},
): EntityExtractor {
  const cap = opts.edgeEntityCap ?? DEFAULT_EDGE_ENTITY_CAP;
  return async (content, memoryId) => {
    const hits = collectEntities(content);

    const nodes: NodeUpsertInput[] = hits.map((h) => ({
      type: 'topic',
      name: h.surface,
      aliases: aliasesFor(h.surface),
      sourceIds: [memoryId],
      provenance: 'heuristic',
    }));

    // Co-occurrence edges among the top-K most frequent entities only.
    const top = [...hits].sort((a, b) => b.count - a.count).slice(0, cap);
    const edges: EdgeUpsertInput[] = [];
    for (let i = 0; i < top.length; i++) {
      for (let j = i + 1; j < top.length; j++) {
        const sourceNodeId = nodeIdFor('topic', top[i].surface);
        const targetNodeId = nodeIdFor('topic', top[j].surface);
        // Distinct surfaces can still normalize to one node id; a self-loop
        // edge is rejected downstream.
        if (sourceNodeId === targetNodeId) continue;
        edges.push({
          type: 'related_to',
          sourceNodeId,
          targetNodeId,
          sourceIds: [memoryId],
          provenance: 'heuristic',
          weight: cooccurrenceWeight(top[i].count, top[j].count),
        });
      }
    }

    return { nodes, edges };
  };
}

/**
 * Default heuristic extractor — the `EntityExtractor` for the vectorless
 * benchmark lane and any caller that wants graph recall without an LLM.
 */
export const heuristicEntityExtractor: EntityExtractor = createHeuristicEntityExtractor();
