import {
  type DocumentInterface,
  type ForgetStore,
  type ForgettableMemory,
  type GraphEdge,
  type GraphStore,
  type MemoryLayer,
  type MemoryStatsStore,
  type MemoryTrack,
  type RecalledMemory,
  type RetentionTier,
  classifyTier,
  readLayer,
  readSourceIds,
  readTrack,
  retentionScore,
} from '@so-memory/mem';
import {
  AGENT_ID_METADATA_KEY,
  ALLOW_AGENTS_METADATA_KEY,
  ALLOW_ROLES_METADATA_KEY,
  ALLOW_USERS_METADATA_KEY,
  KIND_METADATA_KEY,
  OWNER_USER_ID_METADATA_KEY,
  SCOPE_TAGS_METADATA_KEY,
  SESSION_ID_METADATA_KEY,
  TASK_ID_METADATA_KEY,
  VISIBILITY_METADATA_KEY,
} from './agent-memory.js';
import type { Visibility } from './acl.js';

/**
 * UnifiedMemory — the strategy layer's public language. A single object that
 * carries "everything known about one memory": its content + metadata, the
 * first-class fields promoted out of metadata (layer / sourceIds / ownership),
 * the recall-hit explainability (score / source), and — only when hydrated in
 * full — the IO-aggregated stats / retention / relations.
 *
 * The kernel is deliberately unaware of this type; it eats its own native
 * types (`DocumentInterface` / `ForgettableMemory` / …). UnifiedMemory is the
 * agent-side projection that layer filtering, scope isolation, forget mirroring
 * and context assembly all decide against, so those decisions read one shape
 * instead of re-deriving fields from scattered stores (double-write drift).
 */
export interface UnifiedMemory<M extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  content: string;
  metadata: M;

  // Promoted from metadata (zero IO):
  layer: MemoryLayer;
  /**
   * Track discriminator (`episodic` conversation-distilled vs `knowledge`
   * externally-injected). Orthogonal to `layer`. Promoted so recall's
   * track-aware filter reads one shape instead of re-parsing metadata. Absent
   * in metadata → `episodic` (see `readTrack`), so old corpora are unchanged.
   */
  track: MemoryTrack;
  sourceIds: string[];
  agentId?: string;
  sessionId?: string;
  scopeTags?: string[];
  /**
   * Kind discriminator (`session-raw` for the short-term buffer). Promoted so
   * recall's `excludeRaw` post-filter and `collectLayer` read one shape instead
   * of re-parsing metadata. Absent → a normal (non-buffer) memory.
   */
  kind?: string;
  /** L2 only: out of date and could not be rebuilt (see `maybePromotePersona`). */
  stale?: boolean;
  // ACL fields promoted from metadata (axis ① User + axis ② visibility). All
  // optional; absent → pre-ACL owner/scopeTags behavior. See acl.ts / 总纲.
  ownerUserId?: string;
  visibility?: Visibility;
  allowAgents?: string[];
  allowUsers?: string[];
  allowRoles?: string[];
  /**
   * `task` channel binding (axis ②). Spans sessions and agents, unlike
   * `sessionId`. Promoted so the ACL filter reads one shape.
   */
  taskId?: string;

  // Recall hit info (explainability carried into the strategy layer):
  score?: number;
  /** Which router route surfaced this memory as the winner. */
  source?: string;
  /** Multiplier recall applied because this came from the requested workspace. Absent → none. */
  workspaceBoost?: number;

  // Needs IO to aggregate (only via hydrateFull):
  stats?: {
    createdAt?: number;
    lastAccessedAt?: number;
    accessCount?: number;
    salience?: number;
  };
  retention?: { score: number; tier: RetentionTier };
  relations?: { edges: GraphEdge[] };

  // Set by context assembly when this memory was packed as a reference instead
  // of its full body (token overflow degrade — see assemble-context.ts). When
  // true, `content` holds the deterministic reference form, not the original.
  degraded?: boolean;
  /**
   * Drill-down handle for a degraded item: how many tokens the full body would
   * have cost, and the ids to re-hydrate it from. Mirrors the kernel's
   * `RecalledMemory.tokenCount` / `sourceDocIds`. Present only when `degraded`.
   */
  ref?: { fullTokens: number; sourceIds: string[] };
}

function readOwnershipString(
  meta: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const v = meta?.[key];
  return typeof v === 'string' ? v : undefined;
}

function readScopeTagsArray(meta: Record<string, unknown> | undefined): string[] {
  const v = meta?.[SCOPE_TAGS_METADATA_KEY];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.length > 0);
}

/** Read an arbitrary string[] metadata field, filtering out non-strings. */
function readStringArray(meta: Record<string, unknown> | undefined, key: string): string[] {
  const v = meta?.[key];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.length > 0);
}

const VISIBILITIES: ReadonlySet<string> = new Set([
  'private',
  'team',
  'agent',
  'restricted',
  'task',
]);

/** Read the explicit visibility tier, ignoring unknown values. */
function readVisibility(meta: Record<string, unknown> | undefined): Visibility | undefined {
  const v = meta?.[VISIBILITY_METADATA_KEY];
  return typeof v === 'string' && VISIBILITIES.has(v) ? (v as Visibility) : undefined;
}

/**
 * Project a kernel doc (+ optional recall hit) into a UnifiedMemory, promoting
 * the first-class fields out of metadata. ZERO extra IO — this is what layer
 * filtering and scope isolation run on, so it must never touch a store.
 */
export function hydrateShallow<M extends Record<string, unknown> = Record<string, unknown>>(
  doc: DocumentInterface<M>,
  hit?: Pick<RecalledMemory<M>, 'id' | 'score' | 'source'>,
): UnifiedMemory<M> {
  const meta = doc.metadata as Record<string, unknown>;
  const scopeTags = readScopeTagsArray(meta);
  const visibility = readVisibility(meta);
  const ownerUserId = readOwnershipString(meta, OWNER_USER_ID_METADATA_KEY);
  const allowAgents = readStringArray(meta, ALLOW_AGENTS_METADATA_KEY);
  const allowUsers = readStringArray(meta, ALLOW_USERS_METADATA_KEY);
  const allowRoles = readStringArray(meta, ALLOW_ROLES_METADATA_KEY);
  const taskId = readOwnershipString(meta, TASK_ID_METADATA_KEY);
  const kind = readOwnershipString(meta, KIND_METADATA_KEY);
  return {
    id: hit?.id ?? doc.id ?? '',
    content: doc.pageContent,
    metadata: doc.metadata,
    layer: readLayer(meta),
    track: readTrack(meta),
    sourceIds: readSourceIds(meta),
    agentId: readOwnershipString(meta, AGENT_ID_METADATA_KEY),
    sessionId: readOwnershipString(meta, SESSION_ID_METADATA_KEY),
    ...(scopeTags.length > 0 ? { scopeTags } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(meta.stale === true ? { stale: true } : {}),
    ...(ownerUserId !== undefined ? { ownerUserId } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(allowAgents.length > 0 ? { allowAgents } : {}),
    ...(allowUsers.length > 0 ? { allowUsers } : {}),
    ...(allowRoles.length > 0 ? { allowRoles } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(hit?.score !== undefined ? { score: hit.score } : {}),
    ...(hit?.source !== undefined ? { source: hit.source } : {}),
  };
}

/** Data sources hydrateFull reads from — all already public on `Memory`. */
export interface HydrateDeps {
  stats?: MemoryStatsStore;
  forgetLedger?: ForgetStore<ForgettableMemory>;
  graph?: GraphStore;
}

export interface HydrateFullOptions {
  /** Also pull graph neighbors into `relations` (an extra graph query). */
  withRelations?: boolean;
  /** Clock override for retention scoring (tests). */
  now?: number;
}

/**
 * Augment a shallow UnifiedMemory with the IO-aggregated fields: stats from the
 * ranker store, retention from the forget ledger, and (lazily) graph relations.
 * Called only at the final return / `get()` / hard-forget — never in the filter
 * loop. `relations` stays lazy: queried only when `withRelations` is set.
 */
export async function hydrateFull<M extends Record<string, unknown> = Record<string, unknown>>(
  base: UnifiedMemory<M>,
  deps: HydrateDeps,
  opts: HydrateFullOptions = {},
): Promise<UnifiedMemory<M>> {
  const out: UnifiedMemory<M> = { ...base };

  if (deps.stats) {
    const [stats] = await deps.stats.mget([base.id]);
    if (stats) out.stats = stats;
  }

  if (deps.forgetLedger) {
    const row = await deps.forgetLedger.get(base.id);
    if (row) {
      const score = retentionScore(row, undefined, opts.now);
      out.retention = { score, tier: classifyTier(score) };
    }
  }

  if (opts.withRelations && deps.graph?.queryEdges) {
    const edges = await deps.graph.queryEdges({ endpointId: base.id });
    out.relations = { edges };
  }

  return out;
}
