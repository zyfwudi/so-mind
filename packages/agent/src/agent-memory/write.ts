import {
  type EntityExtractor,
  type AgentRememberInput,
  type AgentRememberResult,
  DRAFT_METADATA_KEY,
  KIND_METADATA_KEY,
  KIND_SESSION_RAW,
  ReadOnlyMemoryError,
  SESSION_RECORD_PREFIX,
  WORKSPACE_METADATA_KEY,
} from './types.js';
import { randomBytes } from 'node:crypto';
import { EDITED_AT_METADATA_KEY, HISTORY_METADATA_KEY, pushHistory } from '../layered-meta.js';
import {
  FOLDER_METADATA_KEY,
  LINKS_METADATA_KEY,
  TAGS_METADATA_KEY,
  extractLinks,
  extractTags,
  normalizeFolder,
} from '../notes/parse.js';
import { isForgetExempt, mergeSourceIds } from './helpers.js';
import { AgentMemoryVersions } from './versions.js';
import {
  type Asset,
  type GraphStore,
  type RememberInput,
  type RememberResult,
  type TextSplitter,
  Document,
  MEMORY_TRACK_METADATA_KEY,
  redact,
  sha256Fingerprint,
  upsertEdges,
  upsertNodes,
} from '@so-memory/mem';
import { type UnifiedMemory, hydrateShallow } from '../unified.js';
import {
  type CaptureAssetOptions,
  type CaptureAssetResult,
  captureAsset as captureAssetFn,
} from '../capture.js';
import {
  type IngestMultiVectorResult,
  type SubDocGenerator,
  ingestMultiVector,
} from '../retrieval.js';
import {
  type IngestKnowledgeOptions,
  type IngestKnowledgeResult,
  type KnowledgeSource,
  deriveDirectoryFields,
  ingestKnowledge as ingestKnowledgeFn,
} from '../knowledge/index.js';
import { isPrewarmEmbedder } from '../embedding/prewarm.js';
import { isBackendFailure } from '../embedding/degrade.js';

/** A session record past this size starts the next segment. Far above any ordinary session. */
export const MAX_SESSION_RECORD_CHARS = 200_000;
const MAX_SESSION_SEGMENTS = 200;

export class AgentMemoryWriter<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryVersions<M> {
  async remember(input: AgentRememberInput<M>): Promise<AgentRememberResult> {
    // Dedup (§4.1, first stage): drop a repeat of the same agent+content within
    // the TTL window before any redact / write work. Returns a no-op result so
    // callers don't special-case the drop.
    if (this.dedup && this.dedup.isDuplicate(this.agentId, input.content)) {
      return { id: '', chunkIds: [], deduped: true };
    }

    // Write-side authorization (§8). Single-machine (no roles) → always allowed,
    // zero friction. Throws only once a caller carries roles and the matrix
    // denies — establishing the seam without changing current behavior.
    this.assertWriteAuthorized(input);

    // Write-side redaction (§4.1): strip secrets before content touches any
    // store. Runs before kernel write AND ledger mirror so the original never
    // lands anywhere.
    const content = this.redactOnWrite ? redact(input.content).text : input.content;

    // Refuse before any store is touched: the ledger mirror cannot revive a
    // soft-deleted row, so letting the kernel write proceed would leave the two
    // out of step. Derived layers use random ids and never hit this; a replayed
    // L0 (content-hash id) of a deleted memory is exactly what it should stop.
    if (this.forgetLedger) {
      const targetId = input.id ?? sha256Fingerprint(content, 'mem_');
      const row = await this.forgetLedger.get(targetId);
      if (row?.deleted) return { id: targetId, chunkIds: [], tombstoned: true };
    }
    const rawMetadata = {
      ...(input.metadata ?? {}),
      agentId: this.agentId,
      // Person identity (axis ① User): always stamped so `restricted`/`private`
      // can resolve ownership by person. Defaults to agentId in single-machine.
      ownerUserId: this.userId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      // Directed-sharing labels (layer 2): written verbatim, only when given.
      // We deliberately do NOT auto-inherit this agent's memberships here —
      // sharing scope is an explicit per-memory decision by the caller.
      ...(input.scopeTags && input.scopeTags.length > 0 ? { scopeTags: input.scopeTags } : {}),
      // ACL fields (axis ②): all optional, written only when supplied.
      ...(input.visibility ? { visibility: input.visibility } : {}),
      ...(input.allowAgents && input.allowAgents.length > 0
        ? { allowAgents: input.allowAgents }
        : {}),
      ...(input.allowUsers && input.allowUsers.length > 0 ? { allowUsers: input.allowUsers } : {}),
      ...(input.allowRoles && input.allowRoles.length > 0 ? { allowRoles: input.allowRoles } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
    } as unknown as M;
    const metadata = this.stampPrincipals(rawMetadata);
    const {
      sessionId,
      scopeTags,
      visibility,
      allowAgents,
      allowUsers,
      allowRoles,
      taskId,
      ...rest
    } = input;
    void sessionId;
    void scopeTags;
    void visibility;
    void allowAgents;
    void allowUsers;
    void allowRoles;
    void taskId;
    // layer / sourceIds tagging is delegated to LayeredMemory (kernel policy).
    const result = await this.rememberWithDegrade({ ...rest, content, metadata });
    // Derive the ledger row from the unified view of what we just wrote — one
    // source of truth (metadata authority + input content) rather than hand-
    // wiring each field, which is where double-write drift creeps in. Mirror
    // the layer/sourceIds merge LayeredMemory does so the projection matches
    // what actually landed in the store.
    const storedMeta = {
      ...metadata,
      ...(input.layer ? { layer: input.layer } : {}),
      ...(input.sourceIds && input.sourceIds.length > 0 ? { sourceIds: input.sourceIds } : {}),
    } as M;
    const unified = hydrateShallow<M>({
      id: result.id,
      pageContent: content,
      metadata: storedMeta,
    });
    await this.mirrorToLedger(unified, input.salience);
    return result;
  }

  private async rememberWithDegrade(input: RememberInput<M>): Promise<RememberResult> {
    try {
      return await this.layered.remember(input);
    } catch (err) {
      if (!this.degradeOnEmbeddingFailure || !isBackendFailure(err)) throw err;
      // The vector arm is already parked (one-failure cooldown), so the retry
      // does not pay the transport timeout again.
      return await this.layered.remember({ ...input, enable: { ...input.enable, vector: false } });
    }
  }

  /**
   * Capture a raw turn / tool interaction as a session-scoped short-term buffer
   * (L0). Thin wrapper over `remember` that stamps the two isolation keys —
   * `sessionId` (session narrowing) + `kind: 'session-raw'` (excluded from
   * normal recall, reached only by `collectLayer` during distill). Deliberately
   * stateless: exhaustive collection is done by `collectLayer` via the doc
   * store's `listAll()`, NOT an in-process index — Claude Code spawns a fresh
   * process per hook event, so any in-memory `sessionId → l0Ids` map would be
   * empty by the time distill runs.
   *
   * `capture` never accepts scope/ACL params: the buffer must not leak into
   * team recall channels — it stays agent-private + session-narrowed.
   */
  async capture(
    content: string,
    sessionId?: string,
    opts: { workspace?: string } = {},
  ): Promise<AgentRememberResult> {
    const workspace = opts.workspace ?? this.workspace;
    return this.remember({
      content,
      layer: 'L0',
      // Raw evidence, low salience — aligns with proxy CAPTURE_SALIENCE.
      salience: 0.3,
      // Explicit: raw must never ride a team/agent channel, whatever the
      // ownership defaults later become.
      visibility: 'private',
      ...(sessionId ? { sessionId } : {}),
      metadata: {
        [KIND_METADATA_KEY]: KIND_SESSION_RAW,
        // Conversation-origin: the episodic distillation axis applies to it.
        [MEMORY_TRACK_METADATA_KEY]: 'episodic',
        ...(workspace ? { [WORKSPACE_METADATA_KEY]: workspace } : {}),
      } as unknown as M,
    });
  }

  /**
   * Append one finished conversation turn to this session's single record, creating it
   * on the first turn. A session is one memory that grows, not one memory per turn: the
   * id is derived from (agent, session), so every shell and every hook process lands on
   * the same record without any shared state.
   *
   * A record that would pass {@link MAX_SESSION_RECORD_CHARS} rolls over to a numbered
   * segment, so a very long session stays several readable records rather than one
   * ever-larger rewrite. Appending the same block twice (a retried Stop) is a no-op.
   * Deleting a session record removes it for good; the next turn starts a fresh record
   * holding only the new turn, so deleted text never comes back. A segment that was only
   * soft-deleted by the forget sweep keeps its tombstone and is skipped.
   *
   * Not atomic across processes: two turns finishing in the same instant could both
   * read the old text and one append be lost. Turns of one session end one at a time,
   * so this is a narrow window, not a lock.
   */
  async appendToSession(
    block: string,
    sessionId: string,
    opts: { workspace?: string } = {},
  ): Promise<AgentRememberResult & { appended: boolean }> {
    const workspace = opts.workspace ?? this.workspace;
    const base = sha256Fingerprint(`${this.agentId}\u0000${sessionId}`, SESSION_RECORD_PREFIX);
    for (let segment = 1; segment <= MAX_SESSION_SEGMENTS; segment++) {
      const id = segment === 1 ? base : `${base}-${segment}`;
      const doc = await this.memory.docStore.get(id);
      const prior = doc?.pageContent ?? '';
      if (doc && prior.endsWith(block)) return { id, chunkIds: [], deduped: true, appended: false };
      if (doc && prior.length + block.length + 1 > MAX_SESSION_RECORD_CHARS) continue;

      const res = await this.remember({
        id,
        content: doc ? `${prior}\n${block}` : block,
        layer: 'L0',
        salience: 0.3,
        visibility: 'private',
        sessionId,
        metadata: {
          ...((doc?.metadata ?? {}) as Record<string, unknown>),
          [KIND_METADATA_KEY]: KIND_SESSION_RAW,
          [MEMORY_TRACK_METADATA_KEY]: 'episodic',
          // A record keeps the workspace it was opened in unless a later turn names one.
          ...(workspace ? { [WORKSPACE_METADATA_KEY]: workspace } : {}),
        } as unknown as M,
      });
      if (res.tombstoned) continue;
      return { ...res, appended: true };
    }
    // Every segment is full or deleted: keep the turn as a record of its own rather than lose it.
    return {
      ...(await this.capture(block, sessionId, workspace ? { workspace } : {})),
      appended: true,
    };
  }

  /**
   * Multi-modal capture (§4.1): load an asset (PDF / image / text / URL) via
   * the modality registry, then `remember` each produced document (tagged
   * `sourceType`). Long documents are chunked by the kernel's splitter when
   * configured. A missing loader (e.g. `pdf-parse` not installed) throws from
   * the loader — the caller decides whether to degrade to plain text.
   */
  async captureAsset(asset: Asset, opts: CaptureAssetOptions<M> = {}): Promise<CaptureAssetResult> {
    return captureAssetFn<M>(
      { remember: (input) => this.remember(input as AgentRememberInput<M>) },
      asset,
      opts,
    );
  }

  /**
   * Ingest a knowledge source (local dir / file, later a URL) into this agent's
   * memory as the **knowledge track**. The shared seam behind both injection
   * entry points — the conversation shell (hook / proxy) and the Panel — so
   * knowledge always lands in the same store as conversation memory, isolated
   * only by the `track` tag. Delegates to the pure `ingestKnowledge`, passing
   * this facade as the capture target.
   */
  ingestKnowledge(
    source: KnowledgeSource,
    opts: IngestKnowledgeOptions<M> = {},
  ): Promise<IngestKnowledgeResult> {
    // Declare the capability rather than leaving it implicit: `captureDocument`
    // writes vector rows only, so in the vectorless lane it must not be used,
    // and text sources fall back to `remember` (docStore + FTS).
    return ingestKnowledgeFn<M>(
      {
        vectorEnabled: this.vectorEnabled,
        captureDocument: (input) => this.captureDocument(input),
        captureAsset: (asset, o) => this.captureAsset(asset, o ?? {}),
        remember: (input) => this.remember(input as AgentRememberInput<M>),
        reconcileVersions: (o) => this.reconcileKnowledgeVersions(o),
      },
      source,
      opts,
    );
  }

  /**
   * MultiVector document ingest (§4.1 / §4.3, step 8). For long documents:
   * chunk the parent (+ optional LLM summaries / hypothetical questions), index
   * every view as a sub-vector pointing back at one parent, and store the full
   * parent. A recall match on any view collapses to the parent via the kernel's
   * default parent-expand (sub-docs are tagged under the kernel `sourceIdKey`).
   *
   * Tags the parent with agentId/sessionId/scope like `remember` and mirrors it
   * to the forget ledger. Dedup + redact run write-side, consistent with
   * `remember`. Without a `generator` this is a pure-chunk ingest (no LLM).
   */
  async captureDocument(
    input: AgentRememberInput<M> & { generator?: SubDocGenerator; splitter?: TextSplitter },
  ): Promise<IngestMultiVectorResult & { deduped?: boolean }> {
    if (this.dedup && this.dedup.isDuplicate(this.agentId, input.content)) {
      return { parentId: '', subIds: [], subDocCount: 0, deduped: true };
    }
    this.assertWriteAuthorized(input);
    // MultiVector ingest indexes every sub-doc view as a vector and nothing
    // else — with no vector arm there is no index to write to, so fail loudly
    // instead of silently storing a parent nothing can retrieve.
    const vectorStore = this.memory.vectorStore;
    const embedder = this.memory.embedder;
    if (!vectorStore || !embedder) {
      throw new Error(
        'AgentMemory.captureDocument: requires the vector arm, but this memory runs the ' +
          'vectorless lane (no embedder configured). It only writes vector rows, so the ' +
          'document would be unreachable — use `remember` for a single document, or ' +
          '`ingestKnowledge` (which degrades to `remember` automatically).',
      );
    }
    const rawMetadata = {
      // Default this document-ingest entry to the knowledge track. Spread of
      // `input.metadata` follows, so an explicit `metadata.track` still wins.
      [MEMORY_TRACK_METADATA_KEY]: 'knowledge',
      ...(input.metadata ?? {}),
      agentId: this.agentId,
      ownerUserId: this.userId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.scopeTags && input.scopeTags.length > 0 ? { scopeTags: input.scopeTags } : {}),
      ...(input.visibility ? { visibility: input.visibility } : {}),
      ...(input.allowAgents && input.allowAgents.length > 0
        ? { allowAgents: input.allowAgents }
        : {}),
      ...(input.allowUsers && input.allowUsers.length > 0 ? { allowUsers: input.allowUsers } : {}),
      ...(input.allowRoles && input.allowRoles.length > 0 ? { allowRoles: input.allowRoles } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.layer ? { layer: input.layer } : {}),
      ...(input.sourceIds && input.sourceIds.length > 0 ? { sourceIds: input.sourceIds } : {}),
    } as unknown as M;
    const metadata = this.stampPrincipals(rawMetadata);

    const result = await ingestMultiVector<M>(
      {
        vectorStore,
        docStore: this.memory.docStore,
        embedder,
      },
      {
        content: input.content,
        metadata,
        ...(input.splitter ? { splitter: input.splitter } : {}),
        ...(input.generator ? { generator: input.generator } : {}),
        ...(this.redactOnWrite ? { redact: (t: string) => redact(t).text } : {}),
      },
    );

    // Mirror the parent (post-redact content) into the ledger, matching remember.
    const storedContent = this.redactOnWrite ? redact(input.content).text : input.content;
    const unified = hydrateShallow<M>({
      id: result.parentId,
      pageContent: storedContent,
      metadata,
    });
    await this.mirrorToLedger(unified, input.salience);
    return result;
  }

  /**
   * Mirror a remembered item into the forget ledger as a `ForgettableMemory`,
   * derived from its `UnifiedMemory` projection. Best-effort: a ledger write
   * failure is warned, not thrown, so the primary remember path is never
   * blocked by the (optional) forget bookkeeping.
   */
  private async mirrorToLedger(u: UnifiedMemory<M>, salience: number | undefined): Promise<void> {
    if (!this.forgetLedger) return;
    const nowIso = new Date().toISOString();
    try {
      // Merge-only: a re-remember must not reset age, strength or the
      // distill/requeue cursors, and must never revive a soft-deleted row.
      const existing = await this.forgetLedger.get(u.id);
      if (existing?.deleted) return;
      await this.forgetLedger.set(u.id, {
        ...(existing ?? {
          createdAt: nowIso,
          lastAccessedAt: nowIso,
          accessCount: 0,
          strength: 1,
          reinforcements: 0,
        }),
        id: u.id,
        content: u.content,
        updatedAt: nowIso,
        importance: salience ?? existing?.importance ?? 0.5,
        // layer comes from the promoted UnifiedMemory field (metadata authority),
        // not a separately-threaded input arg.
        ...(u.layer ? { layer: u.layer } : {}),
        pinned: isForgetExempt(u),
      });
    } catch (err) {
      console.warn(`AgentMemory: forget ledger write failed for ${u.id}:`, err);
    }
  }

  /**
   * Remember a memory and extract its entities into the knowledge graph. The
   * `extractor` (caller/LLM-owned) turns content into nodes/edges; both are
   * tagged with the new memory id via `sourceIds` so graph-expanded recall can
   * hydrate the originating document.
   */
  async rememberWithEntities(
    input: AgentRememberInput<M>,
    extractor: EntityExtractor,
  ): Promise<RememberResult> {
    const graph = this.requireGraph();
    const result = await this.remember(input);
    await this.writeEntitiesFor(graph, input.content, result.id, extractor);
    return result;
  }

  /**
   * Bulk variant of {@link rememberWithEntities}. Embeds every text in one
   * batched, concurrent pass first (the kernel's `remember` hands the embedder
   * a single document at a time, which would otherwise make bulk ingestion one
   * serial network request per memory), then writes each memory in order.
   * Without a prewarm-capable embedder (vectorless lane, or an embedder the
   * caller injected unwrapped) it degrades to the sequential path.
   */
  async rememberManyWithEntities(
    inputs: AgentRememberInput<M>[],
    extractor: EntityExtractor,
  ): Promise<RememberResult[]> {
    const embedder = this.memory.embedder;
    const prewarm = isPrewarmEmbedder(embedder) ? embedder : undefined;
    if (prewarm) {
      // Mirror remember()'s redaction so the cached text is what actually gets
      // embedded, then split exactly as the kernel will — the store embeds
      // chunk text, never the parent, so prewarming the parent alone would miss
      // every entry and fall back to one serial request per chunk.
      const parents = inputs
        .map((i) => (this.redactOnWrite ? redact(i.content).text : i.content))
        .filter((t) => t.trim().length > 0);
      const texts = await this.splitForPrewarm(parents);
      await prewarm.prewarm(texts);
    }
    try {
      const results: RememberResult[] = [];
      for (const input of inputs) results.push(await this.rememberWithEntities(input, extractor));
      return results;
    } finally {
      prewarm?.clearPrewarm();
    }
  }

  /**
   * Expand post-redaction parent texts into the exact strings the kernel will
   * embed: one per chunk, or the parent itself when no splitter is configured.
   * `embedContent` is preferred when a splitter set it (heading-path prefix),
   * matching what the vector store actually vectorizes.
   */
  protected async splitForPrewarm(texts: string[]): Promise<string[]> {
    if (!this.splitter) return texts;
    const out: string[] = [];
    for (const text of texts) {
      const chunks = await this.splitter.splitDocuments([
        new Document<M>({ pageContent: text, metadata: {} as M }),
      ]);
      for (const chunk of chunks) out.push(chunk.embedContent ?? chunk.pageContent);
    }
    return out;
  }

  /**
   * Create a panel note: one knowledge-track memory with a stable id, so later
   * edits rewrite it in place. `tags` and `links` are re-derived from the body on
   * every write and stored as metadata (no side tables).
   */
  async createNote(input: {
    content: string;
    folder?: string;
    /** Keep it out of recall until the author adds it to the knowledge line. */
    draft?: boolean;
  }): Promise<AgentRememberResult> {
    if (!input.content.trim()) throw new Error('AgentMemory.createNote: empty content');
    return this.writeNote(`note_${randomBytes(8).toString('hex')}`, input.content, {
      [MEMORY_TRACK_METADATA_KEY]: 'knowledge',
      [KIND_METADATA_KEY]: 'note',
      ...(input.draft ? { [DRAFT_METADATA_KEY]: true } : {}),
      ...(input.folder ? { [FOLDER_METADATA_KEY]: normalizeFolder(input.folder) } : {}),
    } as unknown as M);
  }

  /**
   * Edit a memory in place (same id): its text, folder and/or visibility. Returns
   * undefined for an unknown or unreadable id (indistinguishable); throws
   * `ReadOnlyMemoryError` for a readable one that must not be rewritten (see
   * `editability`). The previous text goes to `history`. Everything else
   * (sources, ACL, track, layer) is carried over from the stored row.
   */
  async update(
    id: string,
    patch: {
      content?: string;
      folder?: string;
      visibility?: AgentRememberInput<M>['visibility'];
      /** Move a note out of (`true`) or into (`false`) the knowledge line. Notes only. */
      draft?: boolean;
    },
  ): Promise<{ id: string } | undefined> {
    const doc = await this.memory.docStore.get(id);
    if (!doc) return undefined;
    const u = hydrateShallow<M>(doc, { id, score: 1, source: 'update' });
    if (!this.passesScope(u, 'agent', undefined)) return undefined;
    const verdict = this.editability(u);
    if (!verdict.editable) throw new ReadOnlyMemoryError(verdict.reason);
    if (patch.draft !== undefined && u.kind !== 'note') {
      throw new ReadOnlyMemoryError('Only notes can be moved in or out of the knowledge line.');
    }

    const content = patch.content ?? doc.pageContent;
    if (!content.trim()) throw new Error('AgentMemory.update: empty content');
    if (patch.visibility !== undefined) {
      const d = this.authorizeWrite({ action: 'set-visibility', isOwnMemory: true });
      if (!d.allowed) throw new Error(`AgentMemory: write denied (${d.rule}): ${d.reason}`);
    }
    const meta = doc.metadata as Record<string, unknown>;
    const changed = content !== doc.pageContent;
    const next: Record<string, unknown> = {
      ...meta,
      ...(patch.folder !== undefined
        ? { [FOLDER_METADATA_KEY]: normalizeFolder(patch.folder) }
        : {}),
      ...(patch.draft !== undefined ? { [DRAFT_METADATA_KEY]: patch.draft } : {}),
      ...(changed
        ? {
            [EDITED_AT_METADATA_KEY]: new Date().toISOString(),
            [HISTORY_METADATA_KEY]: pushHistory(meta[HISTORY_METADATA_KEY], {
              content: doc.pageContent,
              at: new Date().toISOString(),
              ...(typeof meta[EDITED_AT_METADATA_KEY] === 'string' ? { edited: true } : {}),
            }),
          }
        : {}),
    };
    const res = await this.writeNote(id, content, next as unknown as M, {
      layer: u.layer,
      sourceIds: u.sourceIds,
      ...(patch.visibility ? { visibility: patch.visibility } : {}),
    });
    return { id: res.id || id };
  }

  /** Shared tail of `createNote` / `update`: derive directory, tags and links, then `remember`. */
  private async writeNote(
    id: string,
    content: string,
    base: M,
    extra: Partial<AgentRememberInput<M>> = {},
  ): Promise<AgentRememberResult> {
    const sourceUri = (base as Record<string, unknown>).sourceUri;
    const res = await this.remember({
      ...extra,
      id,
      content,
      metadata: {
        ...base,
        ...deriveDirectoryFields(content, sourceUri),
        [TAGS_METADATA_KEY]: extractTags(content),
        [LINKS_METADATA_KEY]: extractLinks(content),
      } as unknown as M,
    });
    if (res.deduped || !res.id) throw new Error('AgentMemory: write suppressed by dedup');
    if (this.graph && this.entityExtractor) {
      await this.writeEntitiesFor(this.graph, content, res.id, this.entityExtractor);
    }
    return res;
  }

  /**
   * Extract entities from one memory's content and upsert them into the graph,
   * stamping the memory id onto every node/edge's sourceIds (so graph_expand can
   * bridge back to the source doc). Shared by `rememberWithEntities` (explicit
   * extractor) and `distill` (the configured `entityExtractor`). No-op when the
   * extractor yields nothing.
   */
  protected async writeEntitiesFor(
    graph: GraphStore,
    content: string,
    memoryId: string,
    extractor: EntityExtractor,
  ): Promise<void> {
    const { nodes, edges } = await extractor(content, memoryId);
    if (nodes.length > 0) {
      await upsertNodes(
        graph,
        nodes.map((n) => ({ ...n, sourceIds: mergeSourceIds(n.sourceIds, memoryId) })),
      );
    }
    if (edges.length > 0) {
      await upsertEdges(
        graph,
        edges.map((e) => ({ ...e, sourceIds: mergeSourceIds(e.sourceIds, memoryId) })),
      );
    }
  }
}
