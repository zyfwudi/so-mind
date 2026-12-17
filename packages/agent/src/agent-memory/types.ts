import type { InjectionSettings } from '../injection-settings.js';
import type { RecallSource } from './source-scope.js';
import type {
  DocumentInterface,
  EdgeUpsertInput,
  ForgetStore,
  ForgettableMemory,
  GraphStore,
  Memory,
  MemoryLayer,
  MemoryTrack,
  NodeUpsertInput,
  RecallOptions,
  RecalledMemory,
  RememberInput,
  RememberResult,
  RetentionStore,
} from '@so-memory/mem';
import type { DedupOptions } from '../capture.js';
import type { Visibility } from '../acl.js';
import type { FactExtractor } from '../structured-fact.js';
import type { ReflectionExtractor } from '../distill-llm.js';
import type { BeliefExtractor } from '../beliefs.js';

/**
 * Metadata keys the facade uses to tag ownership. These are agent-level
 * concepts (the kernel is deliberately unaware of agentId/sessionId), so the
 * keys live here rather than in the kernel's `layers.ts`.
 */
export const AGENT_ID_METADATA_KEY = 'agentId' as const;
export const SESSION_ID_METADATA_KEY = 'sessionId' as const;
/**
 * Which project a session record belongs to (see `resolveWorkspace`). A relevance signal that
 * recall boosts on; it grants and denies nothing, so ACL never reads it.
 */
export const WORKSPACE_METADATA_KEY = 'workspace' as const;
/**
 * Scope visibility labels a memory is shared into (e.g. `team:core`,
 * `project:x`). This is isolation layer 2: a
 * directed-sharing channel that sits *additively* on top of the agentId owner
 * check — a memory is visible if the caller owns it OR one of its scopeTags is
 * in the caller's memberships. Absent → the memory is agent-private as before.
 */
export const SCOPE_TAGS_METADATA_KEY = 'scopeTags' as const;
/**
 * ACL metadata keys (the five orthogonal axes; `acl.ts` is their decision
 * home). All optional
 * and all agent-level — the kernel never reads them. Absent → the memory
 * behaves exactly as pre-ACL (owner + scopeTags two-tier).
 *   - `ownerUserId`  : person identity (axis ① User), survives machine/dir change.
 *   - `visibility`   : explicit read tier (axis ②); absent → inferred from tags.
 *   - `allowAgents`  : `agent` channel — directed instance whitelist (Loadout).
 *   - `allowUsers`   : `restricted` channel — exact user whitelist.
 *   - `allowRoles`   : `restricted` channel — exact role whitelist.
 *   - `taskId`       : `task` channel — the unit of work this memory belongs to.
 */
export const OWNER_USER_ID_METADATA_KEY = 'ownerUserId' as const;
export const VISIBILITY_METADATA_KEY = 'visibility' as const;
export const ALLOW_AGENTS_METADATA_KEY = 'allowAgents' as const;
export const ALLOW_USERS_METADATA_KEY = 'allowUsers' as const;
export const ALLOW_ROLES_METADATA_KEY = 'allowRoles' as const;
/**
 * Task binding (axis ② `task` channel). Distinct from `sessionId`: a task spans
 * sessions and agents (one ticket worked by several agents over several days),
 * a session is one conversation. Drives the `task` visibility grant in
 * `acl.ts` — both the strict tier (`visibility: 'task'`) and the additive
 * channel (taskId present without an explicit visibility).
 */
export const TASK_ID_METADATA_KEY = 'taskId' as const;
/**
 * Kind discriminator on the short-term buffer. `capture` stamps every raw
 * turn/tool interaction as `session-raw` L0. This is the isolation key that
 * keeps the session buffer out of normal recall (post-filtered via
 * `excludeRaw`) while letting `collectLayer` reach exactly it for distillation.
 * The kernel never reads it — an agent-level convention, like agentId/sessionId.
 */
export const KIND_METADATA_KEY = 'kind' as const;
/** Metadata on a session record: the whole-session recap written by distillation, and its title. */
export const SESSION_SUMMARY_METADATA_KEY = 'sessionSummary' as const;
export const SESSION_TITLE_METADATA_KEY = 'sessionTitle' as const;
/** Id prefix of the one record per (agent, session) that conversation turns are appended to. */
export const SESSION_RECORD_PREFIX = 'sess_' as const;
export const KIND_SESSION_RAW = 'session-raw' as const;
/** Kind of an L1 belief a human wrote directly (`/remember`, panel). */
export const KIND_MANUAL_NOTE = 'manual-note' as const;
/**
 * Kind discriminator marking an L2 memory as a user/project persona (as opposed
 * to a generic L2 distillation such as a lesson). Set by `promotePersona`; read
 * by the injection layer to render it under a dedicated `[Persona]` heading and
 * by `promotePersona` itself to locate the current canonical profile.
 */
export const KIND_PERSONA = 'persona' as const;
/**
 * Kind of an L2 profile the user supplied from outside (not distilled from
 * conversation). `injectProfile` writes it pinned: the forget policy never
 * decays or drops it, only an explicit `forget` does.
 */
export const KIND_PROFILE = 'profile' as const;
/**
 * Kinds of the two project-level L2 memories, each tied to one workspace. Both are pinned and
 * external like a profile, but neither is a profile: injecting every pinned profile into every
 * project would put one project's description into another's context.
 *   - `project-understanding`: what the project is, written by the user or generated from its beliefs.
 *   - `project-doc`: the text of one instruction file (`CLAUDE.md`, `AGENTS.md`) as last read.
 */
export const KIND_PROJECT_UNDERSTANDING = 'project-understanding' as const;
export const KIND_PROJECT_DOC = 'project-doc' as const;
/** Which instruction file a `project-doc` memory holds, and a fingerprint of the file it came from. */
export const PROJECT_DOC_NAME_METADATA_KEY = 'projectDocName' as const;
export const PROJECT_DOC_HASH_METADATA_KEY = 'projectDocHash' as const;
export const PROJECT_DOC_TRUNCATED_METADATA_KEY = 'projectDocTruncated' as const;
/**
 * Kind of an L2 memory that records a cross-session principle ("when X, do Y").
 * Stored in the main docStore like any other memory; see `saveLesson`.
 */
export const KIND_LESSON = 'lesson' as const;
/**
 * Kind of the L1 memory that holds a whole session's recap. It is recalled like any belief, so a
 * broad question ("what did we do last time") has something to land on, but it is not a belief:
 * it is never merged into other beliefs, never counted against a session's fact cap, and never
 * fed to the profile. Its id is the session record's id plus {@link SESSION_SUMMARY_ID_SUFFIX}.
 */
export const KIND_SESSION_SUMMARY = 'session-summary' as const;
export const SESSION_SUMMARY_ID_SUFFIX = '~s' as const;

/**
 * `true` on a panel note the user has not added to the knowledge line. It stays
 * readable and editable in the panel but is never recalled or injected; flipping
 * it back to `false` is what "add to knowledge" does.
 */
export const DRAFT_METADATA_KEY = 'draft' as const;

export interface LessonInput {
  content: string;
  context?: string;
  project?: string;
  tags?: string[];
  /** Strength seed in [0, 1] (the memory's salience). Default 0.5. */
  confidence?: number;
  /** `consolidation` = reflected from L1 facts; `manual` = written by a person. */
  source?: 'manual' | 'consolidation';
  /** L1 facts this lesson generalises, for drill-down and cascade delete. */
  sourceIds?: string[];
  visibility?: Visibility;
  scopeTags?: string[];
}

export interface LessonRecallInput {
  query: string;
  project?: string;
  /** Default 5. */
  limit?: number;
  /**
   * Minimum cosine similarity for a lesson that matched only through the vector
   * arm. The vector arm returns its nearest neighbours whatever the query, so
   * without a floor an unrelated lesson would still come back. A lexical (FTS)
   * match always counts. Default 0.35.
   */
  minVectorScore?: number;
}

export interface LessonHit {
  id: string;
  content: string;
  score: number;
  metadata: Record<string, unknown>;
}
/** Where a memory came from, when that matters to policy; `external` = user-supplied. */
export const ORIGIN_METADATA_KEY = 'origin' as const;
export const ORIGIN_EXTERNAL = 'external' as const;

/**
 * Recall isolation scope:
 *   - `'agent'`   : only this instance's agentId (plus untagged shared memories)
 *   - `'session'` : additionally require a matching sessionId
 *   - `'none'`    : no isolation — return every agent's memories
 */
export type RecallScope = 'agent' | 'session' | 'none';

/**
 * Consolidate sentinel state, persisted as JSON in a dedicated ledger row
 * (`consolidate-state:<agentId>`). Both fields are epoch-ms.
 *   - `lastConsolidatedAt` : cursor for the min-interval gate.
 *   - `lockedAt`           : single-flight lock stamp (TTL'd — a crashed run
 *                            self-heals once the TTL lapses).
 */
export interface ConsolidateState {
  lastConsolidatedAt?: number;
  lockedAt?: number;
  /**
   * Reflection cursor: `createdAt` (ISO) of the newest L1 fact already read for lessons.
   * Separate from the profile's folded set, because project facts never fold into a profile.
   */
  lastReflectedAt?: string;
}

/** Outcome of {@link AgentMemory.consolidate}. `ran:false` carries the gate reason. */
export type ConsolidateResult =
  | { ran: false; reason: 'no-ledger' | 'too-soon' | 'not-enough-l1' | 'locked' }
  | {
      ran: true;
      personaPromoted: boolean;
      lessonsCreated: number;
      contradictionsSuperseded: number;
      /** The reflection call failed; the cursor stayed put so the same facts are read next run. */
      reflectionFailed?: boolean;
    };

/**
 * A drill-down request the injection layer emits and {@link AgentMemory.expandReference}
 * resolves — the read side of progressive disclosure (P3). An injected index
 * item carries only a summary; the model asks for the body with an
 * `<<expand:…>>` marker, which `parseExpandMarkers` turns into one of these:
 *   - `{ id }`                              — one memory, full body (`get`).
 *   - `{ sourceIds }`                       — several memories by id (`mget`).
 *   - `{ query, track: 'knowledge' }`       — knowledge-track recall for a
 *                                             directory entry's full chunk(s).
 *   - `{ id, track: 'episodic', toLayer: 'L0' }` — drill an episodic hit down
 *                                             to its raw L0 evidence.
 * All four reuse existing facade capabilities — no kernel change.
 */
export type ExpandRef =
  | { id: string }
  | { sourceIds: string[] }
  | { query: string; track: 'knowledge' }
  | { id: string; track: 'episodic'; toLayer: 'L0' };

/**
 * Summarizer callback — the IO boundary where an LLM distills lower-layer
 * documents into a single higher-layer memory. The kernel never sees an LLM;
 * the agent facade owns this seam.
 *
 * Must return the distilled `content` plus the `sourceIds` it was derived
 * from, so the resulting memory can point back down for drill-down.
 */
export type Summarizer<M extends Record<string, unknown> = Record<string, unknown>> = (
  docs: DocumentInterface<M>[],
) => Promise<{ content: string; sourceIds: string[] }>;

/**
 * Input to the persona summarizer (§persona). Distinct from the generic
 * {@link Summarizer} because building an L2 persona is not a one-shot distill:
 * it evolves an existing profile as new episodes arrive.
 *   - `l1Docs`       : the L1 episodes feeding this promotion round.
 *   - `priorPersona` : the current canonical persona body, present only in
 *                      `'incremental'` mode so the LLM can evolve rather than
 *                      rewrite from scratch.
 *   - `mode`         : `'first'` (cold start, no prior) vs `'incremental'`.
 */
export interface PersonaSummarizerInput<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  l1Docs: DocumentInterface<M>[];
  priorPersona?: string;
  mode: 'first' | 'incremental';
}

/**
 * Persona summarizer callback — the LLM seam that distills L1 episodes into a
 * single evolving L2 persona/project profile. Like {@link Summarizer} it lives
 * in the agent facade (never the kernel) and returns `content` + the
 * `sourceIds` it drew from so the persona can drill back down. Optional: when
 * absent, persona promotion degrades to the generic `summarizer`, then to the
 * zero-LLM `deterministicDistill` — mirroring `distill`'s fallback chain.
 */
export type PersonaSummarizer<M extends Record<string, unknown> = Record<string, unknown>> = (
  input: PersonaSummarizerInput<M>,
) => Promise<{ content: string; sourceIds: string[] }>;

/**
 * AgentMemory — thin session-aware facade over the @so-memory/mem kernel.
 *
 * Scope: cross-session concerns only (agentId / sessionId tagging, layered
 * distillation IO). Retrieval quality and forget policy live in the kernel
 * and MUST NOT be reimplemented here.
 */
/**
 * Project summarizer callback: turns what the sessions of one project established (its facts)
 * and its instruction files into a short description of the project. Same seam shape as
 * {@link PersonaSummarizer}; absent → generating an understanding is refused, never faked.
 */
export type ProjectSummarizer = (input: {
  facts: string[];
  docs: Array<{ name: string; content: string }>;
  prior?: string;
}) => Promise<string>;

/**
 * Entity extractor — the IO boundary where a caller (usually an LLM) turns a
 * memory's content into graph nodes/edges. The kernel has no opinion on
 * entity extraction; the agent facade owns this seam so `rememberWithEntities`
 * can wire the result into the graph store.
 */
export type EntityExtractor = (
  content: string,
  memoryId: string,
) => Promise<{ nodes: NodeUpsertInput[]; edges: EdgeUpsertInput[] }>;

export interface AgentMemoryOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  memory: Memory<M>;
  agentId: string;
  /**
   * Scope memberships this agent belongs to (e.g. `['team:core', 'project:x']`).
   * Isolation layer 2: during recall a memory tagged
   * with any of these `scopeTags` becomes visible to this agent even though it's
   * owned by another agentId. Immutable, like `agentId` — a construction-time
   * identity, not a per-call knob. Default `[]` (no directed sharing → behaves
   * exactly like the two-tier private/global model).
   *
   * NOTE: writing a scopeTag is currently unauthenticated (any agent may tag a
   * memory `team:*`). Write-side access control ("who may write which label")
   * is deferred to the remote/multi-user phase.
   */
  memberships?: string[];
  /**
   * The person behind this agent instance (axis ① User). Unlike `agentId`
   * (machine+dir derived, changes on move), `userId` is stable across machines
   * and projects — it's the subject of `private` ownership, `restricted`
   * whitelists, and team membership. Omitted → defaults to `agentId`, which
   * degrades to the pre-ACL "instance == person" semantics (old data and tests
   * unaffected). Immutable construction-time identity, like `agentId`.
   */
  userId?: string;
  /**
   * Default workspace (see `resolveWorkspace`) stamped on captured sessions and manual notes.
   * A long-lived shell serving several projects passes the workspace per call instead.
   * Omitted → untagged, which recall treats as neutral.
   */
  workspace?: string;
  /**
   * Whether the persona and the current project's description are put in the context whole on
   * every turn (`inject`) or left for the query to find (`recall`). Called on every injection, so
   * a change applies to the next turn without restarting a long-lived shell. Omitted → both
   * `inject`, which is what a query-less cold start has always done.
   */
  injectionPolicy?: () => InjectionSettings;
  /**
   * Roles this user holds across their teams (axis ③), e.g. `['admin']`. Drives
   * the `restricted` role whitelist on the read side and the capability matrix
   * on the write side. Omitted → no roles → single-machine mode: every write is
   * authorized with zero friction (see `authorizeWrite`). Immutable.
   */
  roles?: string[];
  /**
   * LLM-backed distiller. Required only to call `distill` / `promote`;
   * plain remember/recall work without it.
   */
  summarizer?: Summarizer<M>;
  /**
   * LLM-backed persona builder (L1→L2). Required only to get high-quality
   * personas from `promotePersona` / `maybePromotePersona`; when absent those
   * methods degrade to `summarizer`, then to the zero-LLM deterministic path,
   * so they never throw for lack of a persona seam.
   */
  personaSummarizer?: PersonaSummarizer<M>;
  /** LLM-backed project describer. Required only for `generateProjectUnderstanding`. */
  projectSummarizer?: ProjectSummarizer;
  /**
   * LLM-backed structured-fact extractor (P1). When set, `distill` stores
   * multiple structured L1 facts instead of one summary blob. Absent → distill
   * degrades to `deterministicFacts` (one episodic fact per L0 doc), never
   * throwing for a missing seam.
   */
  factExtractor?: FactExtractor<M>;
  /**
   * LLM-backed belief merger. When set, `distill` lets it decide create/update/
   * delete against the candidate beliefs it is shown; every action is validated
   * before it is applied. Absent → deterministic merge (identical normalised
   * content only; paraphrases across sessions still produce separate beliefs).
   */
  beliefExtractor?: BeliefExtractor;
  /**
   * LLM-backed reflection extractor (P2 consolidate). When set, `consolidate`
   * reflects new L1 facts into durable cross-session lessons. Absent →
   * consolidate skips reflection (it never fabricates lessons deterministically).
   */
  reflectionExtractor?: ReflectionExtractor<M>;
  /**
   * Knowledge graph store. Required only for `rememberWithEntities`. When the
   * underlying `memory` was built with a graph, pass the same instance here so
   * writes and recall-time graph expansion share state.
   */
  graph?: GraphStore;
  /**
   * Entity extractor for the graph write side. When set alongside `graph`,
   * `distill` feeds each new L1 fact through it and upserts the resulting
   * nodes/edges — this is what powers the kernel's graph_fts/graph_expand recall
   * arms (without it those arms query an empty table). Absent → distill skips
   * the graph write entirely (zero regression for offline/no-LLM setups). The
   * factory derives this from a `ChatModel` the same way it derives
   * `factExtractor` (see `makeEntityExtractor`).
   */
  entityExtractor?: EntityExtractor;
  /**
   * Forget ledger — an independent `ForgetStore` mirroring every remembered
   * item as a `ForgettableMemory`. Required only for `sweepForget`; the kernel
   * stores (vector/doc/fts) can't be swept directly because they don't expose
   * enumeration. `remember` double-writes here when set.
   */
  forgetLedger?: ForgetStore<ForgettableMemory>;
  /**
   * Persisted retention tiers (hot/warm/cold/evictable). Required only for the
   * `persistRetention` step of `runMaintenance`; omit to skip that step.
   */
  retentionStore?: RetentionStore;
  /**
   * Redact secrets from content before it reaches any store (kernel `redact`:
   * strips `<private>` blocks + common key patterns). Default `true` — this is
   * a write-side security defense aligned with the org's SEC-LEAK standard.
   * Set `false` only when an upstream layer already redacts.
   */
  redactOnWrite?: boolean;
  /**
   * Enable write-side dedup: a repeated `remember` (same agent + content
   * prefix) inside the TTL window is dropped. Pass `true` for defaults or a
   * config object. Omitted → no dedup.
   */
  dedup?: boolean | DedupOptions;
  /**
   * Degrade to the vectorless lane for the current operation when the embedding
   * backend is unreachable. Default `true`.
   *
   * A remote embedder turning a transient outage into a failed `remember` /
   * `recall` would take the whole memory offline; the FTS + graph + lesson arms
   * need no network. With this on, the first transport failure writes/reads
   * vectorless and parks the vector arm for a cooldown (see
   * `withDegrade`), so a dead relay costs one timeout rather than one per call.
   *
   * Only transport failures degrade (unreachable / timeout / HTTP status). A
   * dimension mismatch or a malformed envelope is a real bug and still throws.
   * Set `false` to surface embedding failures verbatim (benchmarks that must
   * not silently measure the wrong lane, or callers doing their own retry).
   */
  degradeOnEmbeddingFailure?: boolean;
}

export interface AgentRememberInput<M extends Record<string, unknown> = Record<string, unknown>>
  extends Omit<RememberInput<M>, 'metadata'> {
  sessionId?: string;
  metadata?: M;
  /** Conceptual layer for this memory. Omitted → kernel treats it as L0. */
  layer?: MemoryLayer;
  /** Pointers to lower-layer doc ids this memory was derived from. */
  sourceIds?: string[];
  /**
   * Scope labels to share this memory into (e.g. `['team:core']`). Agents whose
   * `memberships` intersect these tags can recall it across agentId boundaries.
   * Omitted → agent-private (isolation layer 2).
   */
  scopeTags?: string[];
  /**
   * Explicit read visibility (axis ②). Omitted → inferred: a memory with
   * `scopeTags` reads as `team`, otherwise agent-private, matching pre-ACL
   * behavior. Set `'private'` for strict owner-only (not even admins),
   * `'agent'` with `allowAgents`, `'restricted'` with `allowUsers`/`allowRoles`,
   * or `'task'` with `taskId` for ticket-scoped memory.
   */
  visibility?: Visibility;
  /** `agent` channel: agent instances this memory is directed to (Loadout). */
  allowAgents?: string[];
  /** `restricted` channel: exact user whitelist. */
  allowUsers?: string[];
  /** `restricted` channel: exact role whitelist. */
  allowRoles?: string[];
  /**
   * `task` channel: the unit of work this memory belongs to (e.g. a ticket id).
   * Agents working the same task can recall it across agentId boundaries —
   * additive on its own, strict when paired with `visibility: 'task'`.
   */
  taskId?: string;
}

export interface AgentRecallOptions extends RecallOptions {
  /**
   * Debug switch: restrict results to these layers via post-filter. Default
   * `[]` — every layer is searched.
   *
   * Recall no longer narrows to the distilled layers by default. It searches
   * every layer, then a distilled memory suppresses the direct evidence it was
   * built from (one hop, `preferDerived`), so redundancy is removed without
   * making an undigested memory unreachable. The filter, when given, constrains
   * the `episodic` track only: `knowledge` has no L0→L1→L2 axis and is always
   * admitted. Do not re-enable `['L1','L2']` as a rollback — that silently
   * drops knowledge and undigested memories.
   */
  layers?: MemoryLayer[];
  /**
   * When true, each surviving hit gets its drill-down evidence attached to
   * `evidence`. Default false — drill-down stays caller-triggered so token
   * cost remains predictable.
   */
  autoDrillDown?: boolean;
  /** maxDepth forwarded to `drillDown` when `autoDrillDown` is on. Default 1. */
  drillDepth?: number;
  /**
   * Isolation scope. Default `'agent'` — recall only returns memories owned by
   * this instance's agentId, plus untagged (shared) memories. See `RecallScope`.
   */
  scope?: RecallScope;
  /**
   * Session to isolate to when `scope: 'session'`. When omitted under session
   * scope, recall falls back to `'agent'` behavior and warns.
   */
  sessionId?: string;
  /**
   * The task this recall is being made for. Unlocks the `task` visibility
   * grant: memories bound to this taskId become readable even when owned by
   * another agent. Omitted → no task grant can fire (default, pre-task
   * behavior). Unlike `sessionId` this never narrows — it only widens.
   */
  taskId?: string;
  /**
   * Cap results per source session so one chatty session can't flood the set
   * (`diversifyBySource`, §4.3). Runs after scope isolation, before drill-down.
   * Omitted → no diversification (conservative default; enable to opt in).
   */
  perSourceMax?: number;
  /**
   * Exclude the session-raw short-term buffer from results. Default `true` — a
   * plain `recall` returns distilled memory, not the raw turn/tool capture that
   * `capture` stamps `kind: 'session-raw'`. Set `false` to include it (e.g. to
   * inspect the live buffer). Runs as a post-filter after scope isolation.
   */
  excludeRaw?: boolean;
  /**
   * Let an L1 belief stand in for the raw L0 it was derived from: when both are
   * in the result window, the raw hit is dropped and its slot goes to the next
   * candidate. Default on. `false` is the rollback switch (do NOT restore a
   * `layers` default for this — that would hide knowledge). Live session-raw
   * buffers are never suppressed. See `preferDerived` in the kernel.
   */
  preferDerived?: boolean;
  /**
   * Restrict results to these tracks (`episodic` conversation memory vs
   * `knowledge` injected documents). Omitted → both tracks are recalled and
   * fused in one ranking. `['knowledge']` searches only injected knowledge;
   * `['episodic']` only conversation memory.
   */
  tracks?: MemoryTrack[];
  /**
   * Restrict results to memories whose `metadata.sourceType` is in this list
   * (the modality tag written by `captureAsset`, e.g. `['pdf','markdown']`).
   * Omitted → no sourceType filtering.
   */
  sourceTypes?: string[];
  /**
   * The caller's current workspace (see `resolveWorkspace`). Beliefs distilled from it get
   * their score multiplied by `workspaceBoost` and the result is re-ranked. Nothing is
   * filtered or demoted: other workspaces' memories and untagged ones keep their score.
   * Omitted → ranking is unchanged.
   */
  workspace?: string;
  /** Multiplier for a workspace match. Default 1.25; a value of 1 or less disables the boost. */
  workspaceBoost?: number;
  /**
   * Draw only from these sources (a project's conversation memory by layer, an imported
   * document by section). Applied after the ACL check, so it can only narrow what the caller
   * may already read. Asking for a project's L0 evidence also lets raw session text through.
   * Omitted → no source scoping. Honoured by `recallUnified` only.
   */
  sources?: RecallSource[];
}

export interface AgentRecalledMemory<M extends Record<string, unknown> = Record<string, unknown>>
  extends RecalledMemory<M> {
  /** Lower-layer evidence, populated only when `autoDrillDown` is set. */
  evidence?: RecalledMemory<M>[];
  /** Multiplier applied because the memory came from the requested workspace. Absent → none. */
  workspaceBoost?: number;
}

/**
 * `remember` result, extended with a `deduped` flag. When dedup is enabled and
 * the write was suppressed as a repeat, `deduped` is true and `id` is empty.
 */
export interface AgentRememberResult extends RememberResult {
  deduped?: boolean;
  /** The target id is soft-deleted in the forget ledger; nothing was written. */
  tombstoned?: boolean;
}

/** Thrown by `AgentMemory.update` for a memory that is readable but not editable in place. */
export class ReadOnlyMemoryError extends Error {}

/** Thrown when the caller's role does not permit a write (HTTP 403 in the playground). */
export class WriteDeniedError extends Error {
  constructor(
    message: string,
    readonly rule: string,
  ) {
    super(message);
    this.name = 'WriteDeniedError';
  }
}
