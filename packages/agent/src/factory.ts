import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  InMemoryGraphStore,
  Memory,
  SqliteStore,
  withInputCleaning,
  withInputPrefix,
  recommendedInputPrefixes,
  openMemoryStore,
  TurnAwareSplitter,
  reindexVectorStore,
  type CleanTextOptions,
  type DocStore,
  type DocumentInterface,
  type Embedder,
  type ForgetStore,
  type ForgettableMemory,
  type FusionOptions,
  type GraphStore,
  type HypotheticalAnswerGenerator,
  type MemoryRankerWeights,
  type ReindexResult,
  type Reranker,
  type RetentionScoreRow,
  type RetentionStore,
  type SearchIndex,
  type TextSplitter,
  type TokenizerOptions,
  type VectorStore,
} from '@so-memory/mem';
import {
  AgentMemory,
  type PersonaSummarizer,
  type ProjectSummarizer,
  type Summarizer,
} from './agent-memory.js';
import type { EntityExtractor } from './agent-memory.js';
import type { ChatModel } from './chat/types.js';
import { resolveChat, resolveChatModel } from './chat/config.js';
import { readChatSettings } from './chat/settings.js';
import { readInjectionSettings } from './injection-settings.js';
import {
  type GatewayEmbeddingConfig,
  resolveEmbedTimeoutMs,
  resolveGatewayEmbedder,
} from './embedding/config.js';
import { OpenAIEmbedder } from './embedding/openai.js';
import { withPrewarm } from './embedding/prewarm.js';
import { withDegrade } from './embedding/degrade.js';
import { resolveRerankerFromEnv } from './rerank/config.js';
import { resolveGatewayConfig, type GatewayConfig } from './gateway/config.js';
import {
  type ReflectionExtractor,
  makeFactExtractor,
  makePersonaSummarizer,
  makeProjectSummarizer,
  makeReflectionExtractor,
} from './distill-llm.js';
import { makeEntityExtractor } from './entity-extract-llm.js';
import type { FactExtractor } from './structured-fact.js';
import {
  CJK_SEGMENTER_ENV,
  type StorageMode,
  resolveAgentId,
  resolveStorePath,
  resolveUserId,
  resolveWorkspace,
} from './env.js';
import { createJiebaSegmenters, JIEBA_SEGMENTER_ID } from './tokenizer/jieba.js';

/**
 * OpenAI-compatible embedding config — the kernel's standard-protocol provider.
 * Point `baseUrl` at any compatible service (e.g. a Chinese cloud model such as
 * Qwen via DashScope compatible-mode:
 * `{ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode', model: 'text-embedding-v3', dimensions: 1024 }`).
 * `dimensions` requests an MRL down-projection; `supportsDimensions` forces
 * that field on for a compatible model this kernel doesn't recognise.
 *
 * For a provider with a bespoke protocol, see {@link GatewayEmbeddingConfig}.
 * For a local / on-device / custom model, pass a concrete `Embedder` instance
 * as `embedding` instead.
 */
export interface EmbeddingConfig {
  /** API key. Defaults to `process.env.OPENAI_API_KEY`. */
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  dimensions?: number;
  supportsDimensions?: boolean;
  /**
   * Input cleaning applied before embedding (stripNewLines / whitespace
   * collapse / max-length truncation). Default on. Pass `false` to disable.
   */
  cleanText?: CleanTextOptions | false;
}

/**
 * Options for one-shot assembly of a persistent, batteries-included memory.
 * Everything but `dbPath` has a sensible default so the common case is a
 * single argument.
 */
export interface ManagedMemoryOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * Directory-or-file path for the SQLite database(s). Parent dir is created.
   * Optional: when omitted, resolved from `storage` (defaults to the global
   * store at `$SO_MEMORY_DIR` or `~/.so-memory/memory.db`).
   */
  dbPath?: string;
  /**
   * Storage location strategy, used only when `dbPath` is omitted.
   *   - `mode: 'global'` (default): one store shared across projects.
   *   - `mode: 'project'`: a store under `<cwd>/.so-memory/` that travels with
   *     the repo.
   *   - `dir`: explicit store directory, highest precedence.
   */
  storage?: { mode?: StorageMode; cwd?: string; dir?: string };
  /** Logical collection / namespace. Default `'memories'`. */
  collection?: string;

  /**
   * Embedding configuration. Four shapes:
   *   - **omitted (detect)** — use the built-in OpenAI remote embedder when an
   *     API key is available (`OPENAI_API_KEY`), else **degrade to a vectorless
   *     lane** (no embedder at all). Detection never downloads a local model
   *     and never throws on a missing key. It also
   *     never probes the gateway env unless a shared gateway config is supplied.
   *     A stray token cannot silently change which provider runs.
   *   - **`EmbeddingConfig`** — configure the built-in OpenAI (or compatible)
   *     remote provider. With no resolvable key it degrades to vectorless too.
   *   - **`GatewayEmbeddingConfig`** (`{ provider: 'gateway' }`) — the internal
   *     embedding gateway. Reads `SO_MEMORY_EMBED_*` from the environment; the
   *     backend relay supplies the token cookie, so it needs no local credential
   *     and never degrades to vectorless.
   *   - **`Embedder` instance** — bring your own (local, on-device, custom, or a
   *     remote-vector-store embedder). Bypasses detection and default cleaning:
   *     the caller owns it. This is the extension seam for other providers.
   *   - **`false`** — force the vectorless lane: no embedder and no vector
   *     store are created, so the kernel drops the vector arm from both
   *     `remember` and `recall` on its own — no `enable:{ vector: false }` at
   *     the call site, and no placeholder vectors that could pollute scoring.
   *     Keeps fts + graph + graph_expand + lesson + ranker + forget all
   *     live without touching any native vector binary.
   */
  embedding?: false | Embedder | EmbeddingConfig | GatewayEmbeddingConfig;
  /** Shared gateway config; individual embedding/chat/reranker options still win. */
  gateway?: GatewayConfig;

  /**
   * Degrade to the vectorless lane when the embedding backend is unreachable.
   * Default `true`. See `AgentMemoryOptions.degradeOnEmbeddingFailure` — a dead
   * relay parks the vector arm for a cooldown instead of failing every write
   * and read. Set `false` in benchmarks that must never silently measure the
   * wrong lane.
   */
  degradeOnEmbeddingFailure?: boolean;

  /** Knowledge graph backend. Default `'sqlite'`. `false` disables it. */
  graph?: boolean | 'sqlite' | 'memory';
  /** Application FTS index for keyword recall. Default `true`. */
  fts?: boolean;
  /**
   * CJK word segmentation for the FTS index. Default `false` — the kernel's
   * built-in bigram is used (zero extra dependency). `openProjectMemory` (the
   * shells' entry point) defaults this to `'jieba'` instead; see
   * `CJK_SEGMENTER_ENV`. Set `'jieba'` to use real
   * word segmentation via the optional `@node-rs/jieba` peerDependency; if it
   * is not installed, a warning is logged and segmentation falls back to
   * bigram (never throws). Pass a function to supply your own segmenter.
   * Changing this on an existing store re-tokenizes its FTS index on open.
   */
  chineseSegmenter?: 'jieba' | ((run: string) => string[]) | false;
  /** Forget ledger for `sweepForget`. Default `true` (SQLite-backed). */
  forgetLedger?: boolean;

  /** Advanced kernel knobs — passed straight through to `Memory`. */
  reranker?: Reranker<M>;
  hydeGenerator?: HypotheticalAnswerGenerator;
  /**
   * Splitter for `Memory.remember` — i.e. the **conversation** write path. Wins
   * over {@link ManagedMemoryOptions.splitter} when both are given. Knowledge
   * documents do not come through here; they use `ingestMultiVector`'s own
   * splitter, so the two lines never contend for this one.
   *
   * Default: a `TurnAwareSplitter` (pack whole `[role]` turns up to `chunkSize`
   * tokens, drill into an oversized turn). Pass `false` to write each session as
   * a single vector, as everything did before this option existed.
   */
  conversationSplitter?: TextSplitter | false;
  splitter?: TextSplitter;
  rankerWeights?: MemoryRankerWeights;
  halfLifeHours?: number;
  perRouteK?: number;
  k?: number;
  fusion?: FusionOptions;
  /**
   * Graph expansion damping for entities backing many memories (see
   * `MemoryOptions.graphHubPenalty`). Default {@link DEFAULT_GRAPH_HUB_PENALTY}; `0` turns it off.
   */
  graphHubPenalty?: number;
}

/** Same curve mem0 uses: an entity on 31 memories keeps ~0.53 of its expansion score. */
export const DEFAULT_GRAPH_HUB_PENALTY = 0.001;

export interface ReindexRunOptions {
  /** Parents processed per embed+write batch. Default 128. */
  batchSize?: number;
  /** Progress callback fired after each batch commits. */
  onProgress?: (progress: { reindexed: number; chunks: number }) => void;
}

export interface ManagedMemory<M extends Record<string, unknown> = Record<string, unknown>> {
  memory: Memory<M>;
  /** Undefined in the vectorless lane — see `vectorEnabled`. */
  embedder: Embedder | undefined;
  /**
   * Whether the vector arm is live. `false` in the vectorless lane — either
   * `embedding: false` was passed, or detection found no API key and degraded
   * rather than downloading a local model. There `embedder` is undefined and
   * the kernel drops the vector arm from both `remember` and `recall`, so no
   * `enable:{ vector: false }` is required at the call site. Exposed so shells
   * can report which lane they are in.
   */
  vectorEnabled: boolean;
  graph: GraphStore | undefined;
  forgetLedger: ForgetStore<ForgettableMemory> | undefined;
  /** Persisted retention tiers, read/written by the hard-forget pass. */
  retentionStore: RetentionStore | undefined;
  /** Whether the vector store detected an embedder change and needs reindex. */
  needsReindex: boolean;
  /**
   * Re-embed the whole corpus with the current embedder. Call this after
   * `needsReindex` is true (embedder changed → vectors were reset). NOT run
   * automatically: re-embedding can be slow and consume paid API quota, so the
   * decision is left to the caller. Returns structured counts.
   */
  reindex(opts?: ReindexRunOptions): Promise<ReindexResult>;
  close(): Promise<void>;
}

/**
 * Assemble a persistent SQLite-backed `Memory` plus its side stores (graph,
 * lessons, forget ledger). Async because the SQLite vector store must
 * `init()` before use.
 */
export async function createManagedMemory<
  M extends Record<string, unknown> = Record<string, unknown>,
>(opts: ManagedMemoryOptions<M>): Promise<ManagedMemory<M>> {
  const collection = opts.collection ?? 'memories';
  const dbPath = opts.dbPath ?? resolveStorePath(opts.storage);
  const storeDir = dirname(dbPath) || '.';
  mkdirSync(storeDir, { recursive: true });
  // Project-local stores land inside the user's repo; drop a .gitignore so the
  // binary db + vectors (and any sensitive conversation content) aren't
  // committed by accident. Opt back in by removing this file to share via git.
  if (!opts.dbPath && opts.storage?.mode === 'project' && !opts.storage.dir) {
    writeGitignore(storeDir);
  }

  const resolved = resolveEmbedder<M>(opts);
  const vectorEnabled = resolved.vectorEnabled;
  // Outermost wrapper so bulk writers (`rememberManyWithEntities`) can embed
  // every text in one batched pass; plain single `remember` calls are unaffected.
  // Outermost of the write pipeline: a transport failure from any inner layer
  // (batching / cleaning / provider) trips the cooldown, and the facade retries
  // the operation vectorless. Identity wrappers below still report the real
  // dimensions/name — `withDegrade` delegates through `Object.create`.
  const embedder = resolved.embedder
    ? withPrewarm(
        opts.degradeOnEmbeddingFailure === false
          ? resolved.embedder
          : withDegrade(resolved.embedder),
      )
    : undefined;
  // `vectorEnabled` is false only in the vectorless lane (`embedding: false`, or
  // detect with no API key). There the embedder is absent rather than stubbed,
  // so the kernel drops the vector arm from both `remember` and `recall` on its
  // own — callers no longer have to pass `enable:{vector:false}`. Still
  // surfaced on the handle so shells can report the lane.

  // Reuse the kernel's unified store assembly: one `memory.db`, one pooled
  // connection, one `close()`. Swapping a storage engine = passing an override
  // here (vector `wrapRemote`, a future Neo4j `graph`, an ES `fts`) — the rest
  // of this function is unchanged.
  const graphOverride = opts.graph === 'memory' ? new InMemoryGraphStore() : undefined;
  const tokenizer = resolveSegmenter(opts.chineseSegmenter);
  const store = await openMemoryStore({
    coldDbPath: dbPath,
    ...(embedder
      ? {
          dimensions: embedder.dimensions,
          vectorProvider: {
            provider: embedder.name,
            model: embedder.model ?? '',
            dimensions: embedder.dimensions,
          },
        }
      : {}),
    enable: {
      // No embedder → no vec_* tables; the arm is absent, not stubbed.
      ...(embedder ? {} : { vector: false }),
      fts: opts.fts !== false,
      graph: opts.graph !== false,
    },
    graph: graphOverride,
    ...(tokenizer ? { tokenizer } : {}),
  });
  if (store.needsReindex) {
    console.warn(
      `createManagedMemory: embedder changed for '${dbPath}' — ` +
        'vectors were reset and need re-embedding. Re-remember your corpus.',
    );
  }

  const graph = store.graph;
  const forgetLedger =
    opts.forgetLedger === false
      ? undefined
      : new SqliteStore<ForgettableMemory>(dbPath, `${collection}_forget`);
  // Persisted retention tiers — step 1 of the hard-forget pass reads/writes
  // these. Shares the ledger's on/off switch: scoring rows with no ledger to
  // score would have nothing to enumerate.
  const retentionStore =
    opts.forgetLedger === false
      ? undefined
      : new SqliteStore<RetentionScoreRow>(dbPath, `${collection}_retention`);

  // Conversation splitter: explicit option wins; `false` opts out entirely
  // (pre-splitter behaviour — one vector per session); otherwise default to the
  // turn-aware splitter so long chat logs stop being embedded as one input.
  const conversationSplitter =
    opts.conversationSplitter === undefined
      ? new TurnAwareSplitter()
      : opts.conversationSplitter === false
        ? undefined
        : opts.conversationSplitter;

  const memory = new Memory<M>({
    ...(embedder && store.vectorStore
      ? { vectorStore: store.vectorStore as VectorStore<M>, embedder }
      : {}),
    fts: store.fts as SearchIndex<DocumentInterface<M>> | undefined,
    graph,
    recordManager: store.recordManager,
    stats: store.stats,
    docStore: store.docStore as DocStore<M>,
    // Explicit option wins; otherwise `SO_MEMORY_RERANKER=gateway` opts in (default off).
    reranker: opts.reranker ?? resolveRerankerFromEnv<M>(process.env, opts.gateway),
    hydeGenerator: opts.hydeGenerator,
    splitter: conversationSplitter,
    rankerWeights: opts.rankerWeights,
    halfLifeHours: opts.halfLifeHours,
    perRouteK: opts.perRouteK,
    k: opts.k,
    fusion: opts.fusion,
    graphHubPenalty: opts.graphHubPenalty ?? DEFAULT_GRAPH_HUB_PENALTY,
  });

  return {
    memory,
    embedder,
    vectorEnabled,
    graph,
    forgetLedger,
    retentionStore,
    needsReindex: store.needsReindex,
    reindex(reOpts: ReindexRunOptions = {}) {
      if (!embedder || !store.vectorStore) {
        throw new Error(
          'ManagedMemory.reindex: no vector arm in the vectorless lane (no embedder configured)',
        );
      }
      return reindexVectorStore<M>({
        vectorStore: store.vectorStore as VectorStore<M>,
        newEmbedder: embedder,
        docStore: store.docStore as DocStore<M>,
        splitter: conversationSplitter,
        batchSize: reOpts.batchSize,
        onProgress: reOpts.onProgress,
      });
    },
    async close() {
      await memory.close();
      // The kernel bundle, forgetLedger and stats all share the one pooled
      // connection keyed by `dbPath`; `store.close()` releases it once. Closing
      // per-store would yank the shared handle from its siblings.
      store.close();
    },
  };
}

/**
 * One-shot assembly of an `AgentMemory` wired to a managed kernel. Returns both
 * the agent facade and the underlying managed handle (for `close()` / advanced
 * access).
 *
 * `agentId` is optional: when omitted it's derived from the working directory
 * (`storage.cwd` or `process.cwd()`) via `resolveAgentId`.
 *
 * `summarizer` is the LLM seam for `distill` / `promote` (§决策2): a shell
 * injects it here (proxy reuses its upstream client; the Claude Code hook uses
 * an independent LLM client). Omitted → `distill` degrades to a deterministic,
 * zero-LLM episode rather than throwing (see `AgentMemory#distill`).
 *
 * `personaSummarizer` is the L1→L2 persona seam: when absent, persona promotion
 * degrades to `summarizer`, then to the deterministic path (see
 * `AgentMemory#promotePersona`).
 */
export async function createManagedAgentMemory<
  M extends Record<string, unknown> = Record<string, unknown>,
>(
  opts: ManagedMemoryOptions<M> & {
    agentId?: string;
    /** Person identity. Omitted → equals `agentId` (the pre-ACL single-instance semantics). */
    userId?: string;
    /** Default workspace stamped on captured sessions. See `resolveWorkspace`. */
    workspace?: string;
    summarizer?: Summarizer<M>;
    personaSummarizer?: PersonaSummarizer<M>;
    projectSummarizer?: ProjectSummarizer;
    /**
     * Chat LLM seam (§阶段0). A single `ChatModel` derives the `factExtractor`
     * (P1), `personaSummarizer` and reflection (P2) callbacks. The agent layer
     * carries no built-in HTTP chat client — the shell injects a concrete
     * `ChatModel` (the proxy adapts its upstream client; the Claude Code hook may
     * pass its own). `false` → deterministic degrade; omitted → the gateway when
     * `SO_MEMORY_CHAT=gateway`, otherwise the same degrade. Explicit
     * `summarizer`/`personaSummarizer` win over the chat-derived ones.
     */
    chat?: false | ChatModel;
    factExtractor?: FactExtractor<M>;
    reflectionExtractor?: ReflectionExtractor<M>;
    /**
     * Entity extractor for the graph write side (P-graph). Derived from `chat`
     * like `factExtractor`; an explicit callback wins. Absent (no chat, no
     * override) → distill skips the graph write.
     */
    entityExtractor?: EntityExtractor;
    /** Forwarded to `AgentMemory` — write-side redaction. Default `true`. */
    redactOnWrite?: boolean;
  },
): Promise<{ agent: AgentMemory<M>; managed: ManagedMemory<M> }> {
  const managed = await createManagedMemory<M>(opts);
  const agentId = opts.agentId ?? resolveAgentId(opts.storage?.cwd);
  // An explicit `chat` (including `false`) always wins; only an omitted one reads the environment.
  // Settings live beside the db, so the shells, the playground and the panel all read the same file.
  const chat =
    opts.chat === undefined
      ? resolveChat(
          readChatSettings(dirname(opts.dbPath ?? resolveStorePath(opts.storage))),
          process.env,
          undefined,
          opts.gateway,
        )
      : resolveChatModel(opts.chat);
  // Chat-derived seams, overridden by any explicit callback the caller passed.
  const personaSummarizer =
    opts.personaSummarizer ?? (chat ? makePersonaSummarizer<M>(chat) : undefined);
  const projectSummarizer = opts.projectSummarizer ?? (chat ? makeProjectSummarizer(chat) : undefined);
  const factExtractor = opts.factExtractor ?? (chat ? makeFactExtractor<M>(chat) : undefined);
  const reflectionExtractor =
    opts.reflectionExtractor ?? (chat ? makeReflectionExtractor<M>(chat) : undefined);
  // Graph write side: only meaningful when the managed store actually has a
  // graph; deriving it without one would extract entities with nowhere to go.
  const entityExtractor =
    opts.entityExtractor ?? (chat && managed.graph ? makeEntityExtractor(chat) : undefined);
  // Read on every injection, from the file beside the db, so the panel's choice reaches a hook
  // (a new process per event) and a long-lived proxy alike.
  const settingsDir = dirname(opts.dbPath ?? resolveStorePath(opts.storage));
  const agent = new AgentMemory<M>({
    memory: managed.memory,
    agentId,
    injectionPolicy: () => readInjectionSettings(settingsDir),
    ...(opts.userId ? { userId: opts.userId } : {}),
    ...(opts.workspace ? { workspace: opts.workspace } : {}),
    ...(opts.summarizer ? { summarizer: opts.summarizer } : {}),
    ...(personaSummarizer ? { personaSummarizer } : {}),
    ...(projectSummarizer ? { projectSummarizer } : {}),
    ...(factExtractor ? { factExtractor } : {}),
    ...(reflectionExtractor ? { reflectionExtractor } : {}),
    ...(entityExtractor ? { entityExtractor } : {}),
    graph: managed.graph,
    forgetLedger: managed.forgetLedger,
    ...(managed.retentionStore ? { retentionStore: managed.retentionStore } : {}),
    ...(opts.redactOnWrite !== undefined ? { redactOnWrite: opts.redactOnWrite } : {}),
    ...(opts.degradeOnEmbeddingFailure !== undefined
      ? { degradeOnEmbeddingFailure: opts.degradeOnEmbeddingFailure }
      : {}),
  });
  return { agent, managed };
}

/**
 * Zero-config entry point for facades (hooks / MCP / CLI). Resolves the store
 * path and agentId from the working directory, then assembles a managed
 * `AgentMemory`. Returns the resolved `agentId` and `dbPath` for logging.
 *
 * ```ts
 * const { agent } = await openProjectMemory();                 // global store
 * const { agent } = await openProjectMemory({ storage: 'project' }); // per-repo
 * ```
 */
export async function openProjectMemory<
  M extends Record<string, unknown> = Record<string, unknown>,
>(
  opts: Omit<ManagedMemoryOptions<M>, 'dbPath' | 'storage'> & {
    cwd?: string;
    storage?: StorageMode;
    storeDir?: string;
    userId?: string;
    /** Overrides the workspace derived from `cwd`. */
    workspace?: string;
    summarizer?: Summarizer<M>;
    personaSummarizer?: PersonaSummarizer<M>;
    chat?: false | ChatModel;
    factExtractor?: FactExtractor<M>;
    reflectionExtractor?: ReflectionExtractor<M>;
    entityExtractor?: EntityExtractor;
  } = {},
): Promise<{
  agent: AgentMemory<M>;
  managed: ManagedMemory<M>;
  agentId: string;
  userId: string;
  dbPath: string;
}> {
  const { cwd, storage, storeDir, ...rest } = opts;
  const storageOpts = { mode: storage, cwd, dir: storeDir };
  const dbPath = resolveStorePath(storageOpts);
  const agentId = resolveAgentId(cwd);
  // Shells share a person across every agent on the store; an explicit `userId` wins.
  const userId = rest.userId ?? resolveUserId(storageOpts);
  const { agent, managed } = await createManagedAgentMemory<M>({
    // Shell default: real CJK word segmentation (bigram when jieba is absent).
    chineseSegmenter: resolveShellSegmenter(process.env[CJK_SEGMENTER_ENV]),
    ...rest,
    storage: storageOpts,
    agentId,
    userId,
    // The shell's working directory names the project; an explicit workspace wins.
    workspace: rest.workspace ?? resolveWorkspace(cwd),
  });
  return { agent, managed, agentId, userId, dbPath };
}

/** `SO_MEMORY_CJK_SEGMENTER`: `bigram` opts out; anything else (incl. unset) → jieba. */
export function resolveShellSegmenter(value: string | undefined): 'jieba' | false {
  return (value ?? '').trim().toLowerCase() === 'bigram' ? false : 'jieba';
}

/**
 * Write a `.gitignore` that ignores the whole store directory's contents, so a
 * project-local store isn't committed by accident. Idempotent: never
 * overwrites an existing file (lets users opt into git-tracked sharing).
 */
function writeGitignore(storeDir: string): void {
  try {
    writeFileSync(join(storeDir, '.gitignore'), '# so-memory store — do not commit\n*\n', {
      flag: 'wx',
    });
  } catch {
    // Already exists (wx throws EEXIST) or unwritable — leave user's file be.
  }
}

/**
 * Resolve the `chineseSegmenter` option into kernel tokenizer options, or
 * `undefined` to keep the kernel's built-in bigram. `'jieba'` loads the
 * optional peer dep (fine-grained index cut + precise query cut); if absent it
 * warns and returns undefined (bigram fallback) rather than throwing.
 */
function resolveSegmenter(
  choice: 'jieba' | ((run: string) => string[]) | false | undefined,
): TokenizerOptions | undefined {
  if (!choice) return undefined;
  if (typeof choice === 'function') return { segmentCJK: choice, segmenterId: 'custom' };
  const seg = createJiebaSegmenters();
  if (!seg) {
    console.warn(
      "createManagedMemory: chineseSegmenter 'jieba' requested but '@node-rs/jieba' " +
        'is not installed — falling back to CJK bigram. Run `pnpm add @node-rs/jieba`.',
    );
    return undefined;
  }
  return { segmentCJK: seg.index, segmentCJKQuery: seg.query, segmenterId: JIEBA_SEGMENTER_ID };
}

interface ResolvedEmbedder {
  /** Undefined in the vectorless lane — the vector arm is absent, not stubbed. */
  embedder: Embedder | undefined;
  /** False only in the vectorless lane — recall must gate the vector stream off. */
  vectorEnabled: boolean;
}

function resolveEmbedder<M extends Record<string, unknown>>(
  opts: ManagedMemoryOptions<M>,
): ResolvedEmbedder {
  // Preserve legacy auto-detection without gateway config. A configured lane
  // opts in explicitly, and legacy embedding / false / custom instances win.
  const selected = opts.embedding === undefined && opts.gateway &&
    resolveGatewayConfig(opts.gateway).embedding.enabled;
  const embedding = opts.embedding ??
    (selected ? { provider: 'gateway' as const }
      : opts.gateway?.embedding?.enabled === false ? false : undefined);

  // Vectorless lane: no embedder at all. The kernel treats a missing
  // embedder + vectorStore as "the vector arm does not exist", so there is
  // nothing to gate off and no placeholder vectors to pollute scoring.
  if (embedding === false) {
    return { embedder: undefined, vectorEnabled: false };
  }

  // A concrete embedder instance bypasses detection and default cleaning — the
  // caller owns it and we trust it as real signal.
  // This is the seam for local / on-device / custom / remote-store embedders.
  if (isEmbedder(embedding)) {
    return { embedder: embedding, vectorEnabled: true };
  }

  // Gateway — opt-in through the shared gateway config or an explicit
  // `{ provider: 'gateway' }`. A compatible relay may supply the token cookie,
  // so a local credential is not required.
  if (isGatewayConfig(embedding)) {
    return {
      embedder: finishEmbedder(resolveGatewayEmbedder(embedding, process.env, opts.gateway), {
        cleanText: embedding.cleanText ?? opts.gateway?.embedding?.cleanText,
      }),
      vectorEnabled: true,
    };
  }

  // Config object or omitted → the built-in OpenAI (compatible) remote provider.
  // A resolvable key turns the vector arm on; with no key we degrade to the
  // vectorless lane rather than downloading anything or throwing — an
  // unconfigured caller gets an offline, zero-dependency memory (fts + graph +
  // lesson + ranker + forget stay live). Bring a non-OpenAI or local model by
  // passing an `Embedder` instance instead.
  const config = embedding ?? {};
  const apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return { embedder: undefined, vectorEnabled: false };
  }
  return { embedder: finishEmbedder(buildOpenAI(config, apiKey), config), vectorEnabled: true };
}

/** Structural check: config objects have no `embedQuery`; Embedder instances do. */
function isEmbedder(
  v: false | Embedder | EmbeddingConfig | GatewayEmbeddingConfig | undefined,
): v is Embedder {
  return typeof v === 'object' && v !== null && typeof (v as Embedder).embedQuery === 'function';
}

/** Discriminates on `provider`; the OpenAI config shape has no such field. */
function isGatewayConfig(
  v: EmbeddingConfig | GatewayEmbeddingConfig | undefined,
): v is GatewayEmbeddingConfig {
  return (
    typeof v === 'object' && v !== null && (v as GatewayEmbeddingConfig).provider === 'gateway'
  );
}

function buildOpenAI(config: EmbeddingConfig, apiKey: string): Embedder {
  const timeoutMs = resolveEmbedTimeoutMs();
  const base = new OpenAIEmbedder({
    apiKey,
    model: config.model,
    baseUrl: config.baseUrl,
    ...(config.dimensions !== undefined ? { dimensions: config.dimensions } : {}),
    ...(config.supportsDimensions !== undefined
      ? { supportsDimensions: config.supportsDimensions }
      : {}),
    // Same knob as the gateway lane: a slow remote provider is the failure
    // mode shared by every network embedder.
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  // bge/e5/gte follow the query:/passage: convention; OpenAI & Qwen don't.
  const prefixes = recommendedInputPrefixes(config.model);
  return prefixes ? withInputPrefix(base, prefixes) : base;
}

/** At most one truncation warning per window, so a batch write never floods the log. */
const TRUNCATE_WARN_INTERVAL_MS = 30_000;
let lastTruncateWarnAt = 0;
let suppressedTruncations = 0;

function warnOnTruncate(info: { originalTokens: number; keptTokens: number }): void {
  const now = Date.now();
  if (now - lastTruncateWarnAt < TRUNCATE_WARN_INTERVAL_MS) {
    suppressedTruncations++;
    return;
  }
  const extra = suppressedTruncations > 0 ? ` (+${suppressedTruncations} more suppressed)` : '';
  suppressedTruncations = 0;
  lastTruncateWarnAt = now;
  // Token counts only — the text itself may be user content and must not be logged.
  console.warn(
    `embedding input truncated: ${info.originalTokens} estimated tokens → ${info.keptTokens}${extra}`,
  );
}

function finishEmbedder(
  base: Embedder,
  config: { cleanText?: CleanTextOptions | false },
): Embedder {
  if (config.cleanText === false) return base;
  // Default cap is a token estimate (DEFAULT_EMBED_MAX_TOKENS), not a char count,
  // so CJK-heavy text is not silently over-truncated by a 16000-char rule.
  return withInputCleaning(base, config.cleanText ?? { onTruncate: warnOnTruncate });
}
