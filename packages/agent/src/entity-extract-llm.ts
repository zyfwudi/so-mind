import {
  type EdgeUpsertInput,
  type GraphEdgeType,
  type GraphNodeType,
  type NodeUpsertInput,
  nodeIdFor,
} from '@so-memory/mem';
import type { EntityExtractor } from './agent-memory.js';
import { CHAT_TASK_MAX_TOKENS } from './chat/settings.js';
import { parseJsonObject } from './distill/json.js';
import { FACT_INPUT_MAX_CHARS } from './distill/policy.js';
import { untrusted } from './distill/prompt.js';
import { ENTITY_SYSTEM } from './distill/prompts.js';
import type { ChatModel } from './chat/types.js';

/**
 * LLM-backed entity extractor for the graph arm — the write-side counterpart to
 * {@link createHeuristicEntityExtractor}. Mirrors the `make*Extractor` seam in
 * `distill-llm.ts`: a shell injects a `ChatModel`, the factory derives this
 * extractor from it, and `distill` feeds each new L1 fact through it so the
 * kernel's graph_fts/graph_expand arms query real data instead of an empty
 * table.
 *
 * Why LLM over the heuristic default: the heuristic path is capitalized-token +
 * co-occurrence, good enough for the vectorless benchmark lane but noisy in
 * prose. Where a chat model is already configured (proxy always, hook
 * optionally) we get typed nodes and directed relations, aligning with how the
 * agent layer derives its other extractors (factExtractor / reflectionExtractor).
 */


const VALID_NODE_TYPES = new Set<GraphNodeType>([
  'file',
  'function',
  'concept',
  'error',
  'decision',
  'pattern',
  'library',
  'person',
  'project',
  'preference',
  'location',
  'organization',
  'event',
  'topic',
  'tag',
  'custom',
]);

const VALID_EDGE_TYPES = new Set<GraphEdgeType>([
  'uses',
  'imports',
  'modifies',
  'causes',
  'fixes',
  'depends_on',
  'related_to',
  'works_at',
  'prefers',
  'blocked_by',
  'caused_by',
  'optimizes_for',
  'rejected',
  'avoids',
  'located_in',
  'succeeded_by',
  'mentions',
  'custom',
]);


/** A finite number in [0, 1], else undefined. */
function readConfidence(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined;
}

/** A parseable date as ISO, else undefined — a bad date must not reach valid-time. */
function readDate(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.trim().length === 0) return undefined;
  const ms = Date.parse(v.trim());
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/**
 * Build an {@link EntityExtractor} from a chat model. On any failure — network,
 * malformed JSON — returns empty nodes/edges so `distill` simply skips the graph
 * write rather than throwing (mirrors makeFactExtractor's degrade-to-empty).
 */
export function makeEntityExtractor(chat: ChatModel): EntityExtractor {
  return async (content, memoryId) => {
    const text = content.trim();
    if (text.length === 0) return { nodes: [], edges: [] };
    try {
      const reply = await chat.complete(
        [
          { role: 'system', content: ENTITY_SYSTEM },
          { role: 'user', content: untrusted(text.slice(0, FACT_INPUT_MAX_CHARS)) },
        ],
        { temperature: 0, maxTokens: CHAT_TASK_MAX_TOKENS.entities },
      );
      const obj = parseJsonObject(reply);
      const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
      const rawEdges = Array.isArray(obj.edges) ? obj.edges : [];

      // Collect nodes first; track which names resolved so edges can only point
      // at real nodes. Key on the derived node id (lowercased name) so a
      // differently-cased edge endpoint still matches.
      const nodes: NodeUpsertInput[] = [];
      const nodeIdByName = new Map<string, { id: string; type: GraphNodeType }>();
      for (const el of rawNodes) {
        if (typeof el !== 'object' || el === null) continue;
        const o = el as Record<string, unknown>;
        const name = typeof o.name === 'string' ? o.name.trim() : '';
        if (!name) continue;
        const type: GraphNodeType = VALID_NODE_TYPES.has(o.type as GraphNodeType)
          ? (o.type as GraphNodeType)
          : 'topic';
        const aliases = Array.isArray(o.aliases)
          ? o.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          : undefined;
        nodes.push({
          type,
          name,
          ...(aliases && aliases.length > 0 ? { aliases } : {}),
          sourceIds: [memoryId],
          provenance: 'llm',
        });
        nodeIdByName.set(name.toLowerCase(), { id: nodeIdFor(type, name), type });
      }

      const edges: EdgeUpsertInput[] = [];
      for (const el of rawEdges) {
        if (typeof el !== 'object' || el === null) continue;
        const o = el as Record<string, unknown>;
        const source = typeof o.source === 'string' ? o.source.trim().toLowerCase() : '';
        const target = typeof o.target === 'string' ? o.target.trim().toLowerCase() : '';
        const src = nodeIdByName.get(source);
        const tgt = nodeIdByName.get(target);
        // Only wire edges between entities the model also returned as nodes.
        if (!src || !tgt || src.id === tgt.id) continue;
        const type: GraphEdgeType = VALID_EDGE_TYPES.has(o.type as GraphEdgeType)
          ? (o.type as GraphEdgeType)
          : 'related_to';
        const confidence = readConfidence(o.confidence);
        const tvalid = readDate(o.since);
        let tvalidEnd = readDate(o.until);
        // An end before the start is a model error; keep the start only.
        if (tvalid && tvalidEnd && Date.parse(tvalidEnd) < Date.parse(tvalid)) tvalidEnd = undefined;
        edges.push({
          type,
          sourceNodeId: src.id,
          targetNodeId: tgt.id,
          sourceIds: [memoryId],
          provenance: 'llm',
          ...(confidence !== undefined ? { confidence } : {}),
          ...(tvalid ? { tvalid } : {}),
          ...(tvalidEnd ? { tvalidEnd } : {}),
        });
      }

      return { nodes, edges };
    } catch {
      // Degrade to no-op: distill skips the graph write, graph arm stays safe.
      return { nodes: [], edges: [] };
    }
  };
}
