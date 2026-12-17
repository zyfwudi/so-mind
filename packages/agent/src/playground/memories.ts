import { type MemoryLayer, type MemoryTrack, approxTokenLength } from '@so-memory/mem';
import { AgentMemory, ProjectUnderstandingError } from '../agent-memory.js';
import type { ManagedMemory } from '../factory.js';
import {
  type RecallSource,
  type SourceMatch,
  documentIdOf,
  hitSourceInfo,
} from '../agent-memory/source-scope.js';
import type { InjectionSettings } from '../injection-settings.js';
import { backupStoreFile } from './backup.js';
import {
  type IngestKnowledgeResult,
  SUPERSEDED_BY_METADATA_KEY,
  TITLE_METADATA_KEY,
  TextSource,
} from '../knowledge/index.js';
import { SOURCE_URI_METADATA_KEY } from '../knowledge/versioning.js';
import { type DocChunk, fileNameOf, sectionDocName, sectionRef } from '../knowledge/sections.js';
import {
  HISTORY_METADATA_KEY,
  type HistoryEntry,
  ORIGIN_SESSION_IDS_METADATA_KEY,
  ORIGIN_WORKSPACES_METADATA_KEY,
  PERSONA_SCOPE_METADATA_KEY,
  STALE_METADATA_KEY,
  TRUST_METADATA_KEY,
  proofCountOf,
} from '../layered-meta.js';
import {
  DRAFT_METADATA_KEY,
  ReadOnlyMemoryError,
  SESSION_SUMMARY_METADATA_KEY,
  SESSION_TITLE_METADATA_KEY,
  PROJECT_DOC_NAME_METADATA_KEY,
  PROJECT_DOC_TRUNCATED_METADATA_KEY,
  WORKSPACE_METADATA_KEY,
} from '../agent-memory/types.js';
import {
  FOLDER_METADATA_KEY,
  extractLinks,
  tagsOf,
  normalizeFolder,
  titleOf,
} from '../notes/parse.js';
import {
  type AclDecision,
  type EffectiveVisibility,
  type MemorySharing,
  ROLE_CAPABILITIES,
  type SharingSpec,
  VISIBILITY_TIERS,
  type WriteAction,
} from '../acl.js';
import type { UnifiedMemory } from '../unified.js';
import { PlaygroundError } from './playground.js';

type Meta = Record<string, unknown>;

/** The write could not start because another writer holds the lock (→ HTTP 409). */
export class PlaygroundBusy extends Error {}

/** List rows carry a preview only; the full body is one `get` away. */
const PREVIEW_CHARS = 240;

export interface MemoryItem {
  id: string;
  track: MemoryTrack;
  layer: MemoryLayer;
  /** First heading, else the stored directory title. */
  title: string;
  /** `''` = unfiled. */
  folder: string;
  tags: string[];
  /** Targets of `[[links]]` in the body. */
  links: string[];
  editable: boolean;
  /** Why it is read-only, or a caution when it is editable. */
  editNote?: string;
  /** Why the viewer may read this memory: the ACL rule that granted it. */
  access: { rule: string; reason: string };
  /** Who can read it: effective tier, ACL fields and reader labels. */
  sharing: MemorySharing;
  /** Whether the viewer may change who can read it; `sharingNote` says why not. */
  sharingEditable: boolean;
  sharingNote?: string;
  /** Present on distilled (L1 / L2) memories only. */
  derived?: DerivedInfo;
  /** Full body on `get`, a short preview on `list`. */
  content: string;
  truncated: boolean;
  sourceUri?: string;
  sourceIds: string[];
  agentId?: string;
  ownerUserId?: string;
  visibility?: string;
  kind?: string;
  /** A newer version of this knowledge source replaced it; recall hides it. */
  superseded: boolean;
  /** A note the author has not added to the knowledge line: visible here, never recalled. */
  draft: boolean;
  /** How many sections the document this row belongs to was cut into; absent for a single memory. */
  sections?: number;
  /** Knowledge only: the document this row belongs to, as a recall `sources` entry names it. */
  docId?: string;
  /** On a session record (L0) or a project memory: the project it belongs to (`host/owner/repo`, or a local key). */
  workspace?: string;
  /** On a project file memory: which file it holds, and whether the text was cut to fit. */
  projectDoc?: { name: string; truncated: boolean };
  /** On a session record (L0): the title and whole-session summary distillation wrote for it. */
  sessionTitle?: string;
  sessionSummary?: string;
  /** On a session record: when it was last distilled, and whether text came in since (or it never was). */
  distill?: { at?: string; pending: boolean; total: number; seen: number };
  updatedAt?: number;
}

/**
 * What the panel may show of a distilled (L1 / L2) memory. A whitelist, not a copy
 * of `metadata`: the rest of it stays server-side.
 */
export interface DerivedInfo {
  /** Evidence this rests on: live pointers plus any folded away by the cap. */
  proofCount: number;
  /** Sessions it was distilled from, newest last. */
  sessionCount: number;
  /** Projects it was distilled from; recall favours it when the caller is in one of them. */
  workspaces: string[];
  /** `untrusted` when every piece of its evidence came from an untrusted source. */
  trust: 'trusted' | 'untrusted';
  /** A profile known to be out of date that could not be rebuilt. */
  stale: boolean;
  /** Whose profile this is (L2 personas only). */
  scope?: 'user' | 'agent';
  /** 0-100 score the distiller gave the fact (L1); absent for beliefs written before scoring. */
  importance?: number;
  /** Earlier texts, oldest first. Capped by the writer. */
  history: Array<{ content: string; at: string; edited: boolean }>;
}

/** Served at `GET /api/access`: the acting identity, its write rights, and the rules. */
export interface AccessOverview {
  agentId: string;
  userId: string;
  roles: string[];
  memberships: string[];
  /** True when no roles are assigned, so every write is allowed. */
  singleMachine: boolean;
  permissions: Record<WriteAction, AclDecision>;
  tiers: Array<{ id: EffectiveVisibility; summary: string }>;
  matrix: typeof ROLE_CAPABILITIES;
}

export interface MemoryPage {
  items: MemoryItem[];
  total: number;
  offset: number;
  limit: number;
}

export interface ListMemoriesInput {
  tracks?: MemoryTrack[];
  layers?: MemoryLayer[];
  text?: string;
  folder?: string;
  tag?: string;
  agent?: string;
  /** One row per imported document instead of one per section. */
  collapseSections?: boolean;
  offset?: number;
  limit?: number;
}

/** An imported document reassembled from its chunks; `active` is the chunk the requested id points at. */
export interface MemoryDocument {
  docId: string;
  chunks: DocChunk[];
  active: number;
}

/**
 * Panel-facing read / delete / ingest over the whole store (not just playground
 * uploads). Transport-agnostic; every read and delete goes through the
 * `AgentMemory` ACL, so a denied id is indistinguishable from an unknown one.
 */
export class MemoryBrowser {
  /**
   * `agent` is the identity the panel runs as: the one that writes and deletes.
   * `managed` lets `viewAs` build a read-only facade for another agent over the
   * same store; omit it and viewing as someone else is unavailable.
   */
  constructor(
    private readonly agent: AgentMemory<Meta>,
    private readonly managed?: ManagedMemory<Meta>,
    /** Where the store file lives; enables the pre-adoption backup. */
    private readonly dbPath?: string,
  ) {}

  /**
   * Preview (default) or run the one-time re-owning of memory written before the
   * person identity existed. A real run takes a consistent backup of the store
   * first and refuses to proceed if that backup cannot be made.
   */
  async adopt(opts: { dryRun?: boolean; limit?: number } = {}) {
    const dryRun = opts.dryRun ?? true;
    if (dryRun)
      return { ...(await this.agent.adoptLegacyOwnership({ ...opts, dryRun })), backup: undefined };
    if (!this.dbPath)
      throw new PlaygroundError('no database path: cannot take a backup, so not adopting');
    let backup: string;
    try {
      backup = backupStoreFile(this.dbPath);
    } catch (err) {
      throw new PlaygroundError(
        `backup failed, nothing was changed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const result = await this.agent.adoptLegacyOwnership({ ...opts, dryRun });
    return { ...result, backup };
  }

  /**
   * Make the summaries distillation already wrote recallable. Preview by default. It adds
   * recap memories and changes nothing else, and costs no model call, so it needs no backup.
   */
  async backfillSummaries(opts: { dryRun?: boolean } = {}) {
    const result = await this.agent.backfillSessionSummaries({ dryRun: opts.dryRun ?? true });
    return { dryRun: opts.dryRun ?? true, ...result };
  }

  /** Who the panel is, for the "viewing as" banner. */
  identity() {
    return this.agent.identity();
  }

  /**
   * A read-only browser that sees exactly what `agentId` would see: same store,
   * same person, that agent's identity. Only ids the caller can already see in
   * `facets().agents` are accepted, so this cannot be used to probe for agents.
   * The returned object has no write methods.
   */
  async viewAs(agentId: string): Promise<ReadOnlyBrowser | undefined> {
    if (!this.managed) return undefined;
    if (agentId === this.agent.identity().agentId) return this.readOnly(this.agent);
    const known = (await this.agent.facets()).agents.some((a) => a.id === agentId);
    if (!known) return undefined;
    const viewer = new AgentMemory<Meta>({
      memory: this.managed.memory,
      agentId,
      userId: this.agent.identity().userId,
      forgetLedger: this.managed.forgetLedger,
      graph: this.managed.graph,
    });
    return this.readOnly(viewer);
  }

  /**
   * What an agent in `workspace` is handed whole on every turn under the current injection
   * setting: the persona and pinned profiles, and that project's description. This is the same
   * list the cold start and a query-driven injection use, so the panel shows what really happens.
   * Writes nothing.
   */
  async injectionPreview(
    workspace?: string,
    policy?: InjectionSettings,
  ): Promise<InjectionItem[]> {
    const whole = await this.agent.injectedWhole(workspace, policy);
    return whole.map((u) => ({
      id: u.id,
      kind: u.kind ?? 'memory',
      title: titleOf(u.content, u.metadata[TITLE_METADATA_KEY]),
      snippet: u.content.length > PREVIEW_CHARS ? `${u.content.slice(0, PREVIEW_CHARS)}…` : u.content,
      tokenCount: approxTokenLength(u.content),
      ...(typeof u.metadata[WORKSPACE_METADATA_KEY] === 'string'
        ? { workspace: u.metadata[WORKSPACE_METADATA_KEY] as string }
        : {}),
    }));
  }

  /**
   * Recall as the panel's own identity, or as `as` when a trusted caller (the
   * scheduler) names someone else. Writes nothing. Each hit carries the ACL rule
   * that let this identity read it, so a recommendation can cite its basis.
   */
  async recall(input: RecallInput, as?: RecallAs): Promise<RecallResult> {
    let viewer = this.agent;
    if (as) {
      if (!this.managed) throw new PlaygroundError('recalling as another identity is unavailable');
      viewer = new AgentMemory<Meta>({
        memory: this.managed.memory,
        agentId: as.agentId,
        userId: as.userId,
        ...(as.roles ? { roles: as.roles } : {}),
        ...(as.memberships ? { memberships: as.memberships } : {}),
        forgetLedger: this.managed.forgetLedger,
        graph: this.managed.graph,
      });
    }
    const found = await viewer.recallUnified(input.query, {
      k: input.k ?? 10,
      // A scheduler probe is not a use of the memory: do not let it count as an access.
      readOnly: true,
      ...(input.tracks ? { tracks: input.tracks } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.sources ? { sources: input.sources } : {}),
    });
    const { agentId, userId } = viewer.identity();
    return {
      identity: { agentId, userId },
      ...(input.taskId ? { taskId: input.taskId } : {}),
      hits: found.map((u) => {
        const owner = u.ownerUserId;
        return {
          id: u.id,
          track: u.track,
          layer: u.layer,
          title: titleOf(u.content, u.metadata[TITLE_METADATA_KEY]),
          snippet: u.content.length > PREVIEW_CHARS ? `${u.content.slice(0, PREVIEW_CHARS)}…` : u.content,
          score: u.score ?? 0,
          ...(u.source ? { source: u.source } : {}),
          tokenCount: approxTokenLength(u.content),
          ...(owner ? { ownerUserId: owner } : {}),
          access: viewer.explainRead(u, 'agent', undefined, input.taskId),
          ...hitSourceInfo(u, input.sources),
        };
      }),
    };
  }

  private readOnly(viewer: AgentMemory<Meta>): ReadOnlyBrowser {
    const view = new MemoryBrowser(viewer);
    return {
      identity: () => viewer.identity(),
      list: (input) => view.list(input),
      get: (id) => view.get(id),
      facets: (opts) => view.facets(opts),
      stats: () => view.stats(),
      links: (id) => view.links(id),
      document: (id) => view.document(id),
      graph: () => view.graph(),
      blocks: (id) => view.blocks(id),
      localGraph: (id, depth) => view.localGraph(id, depth),
      searchBlocks: (q, limit) => view.searchBlocks(q, limit),
    };
  }

  async list(input: ListMemoriesInput = {}): Promise<MemoryPage> {
    const { items, total } = await this.agent.list(input);
    const status = await this.agent.distillStatus(items);
    return {
      items: items.map((u) => this.item(u, false, status.get(u.id))),
      total,
      offset: Math.max(0, Math.trunc(input.offset ?? 0)),
      limit: Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 200),
    };
  }

  async get(id: string): Promise<MemoryItem | undefined> {
    const u = await this.agent.get(id);
    if (!u) return undefined;
    return this.item(u, true, (await this.agent.distillStatus([u])).get(u.id));
  }

  /**
   * Distill the part of a session the agent has not read yet. Undefined = unknown or not
   * permitted. A busy lock is a 409; an id that is not a session record is a 400.
   */
  async distillSession(id: string): Promise<{ item: MemoryItem; created: number } | undefined> {
    let out: Awaited<ReturnType<AgentMemory<Meta>['distillRecord']>>;
    try {
      out = await this.agent.distillRecord(id);
    } catch (err) {
      if (err instanceof Error && /not a session record/.test(err.message)) {
        throw new PlaygroundError('only a session record can be distilled');
      }
      throw err;
    }
    if (!out) return undefined;
    if (out.skipped === 'busy') {
      throw new PlaygroundBusy('Another process is writing derived memory. Try again in a moment.');
    }
    const item = await this.get(id);
    return item ? { item, created: out.l1Ids.length } : undefined;
  }

  /** What the panel shows for one project: its description and the instruction files as last read. */
  async project(workspace: string): Promise<{ understanding?: MemoryItem; docs: MemoryItem[] }> {
    const view = await this.agent.projectView(workspace);
    return {
      ...(view.understanding ? { understanding: this.item(view.understanding, true) } : {}),
      docs: view.docs.map((d) => this.item(d, true)),
    };
  }

  /** Save the description a person wrote, replacing the earlier one. */
  async saveProjectUnderstanding(workspace: string, content: string): Promise<MemoryItem> {
    if (!content.trim()) throw new PlaygroundError('content is empty');
    const { id } = await this.agent.saveProjectUnderstanding(workspace, content);
    const item = await this.get(id);
    if (!item) throw new Error('project description vanished after write');
    return item;
  }

  /**
   * Have the model describe the project. A missing model or nothing to describe is the caller's
   * to fix (400, with the reason in words); a busy lock is a 409.
   */
  async generateProjectUnderstanding(
    workspace: string,
  ): Promise<{ item: MemoryItem; mode: 'first' | 'update' }> {
    try {
      const out = await this.agent.generateProjectUnderstanding(workspace);
      const item = await this.get(out.id);
      if (!item) throw new Error('project description vanished after write');
      return { item, mode: out.mode };
    } catch (err) {
      if (err instanceof ProjectUnderstandingError) {
        if (err.reason === 'busy') throw new PlaygroundBusy(err.message);
        throw new PlaygroundError(err.message);
      }
      throw err;
    }
  }

  /**
   * Rebuild the personal profile now instead of waiting for the threshold. It folds the personal
   * facts not yet in it; with none to fold it says so rather than rewriting the same text.
   */
  async rebuildPersona(): Promise<{
    item?: MemoryItem;
    mode?: 'first' | 'incremental';
    reason?: string;
  }> {
    try {
      // From scratch on every personal fact, so project details an older prompt let in are not carried over.
      const out = await this.agent.promotePersona({ rebuild: true });
      const item = await this.get(out.l2Id);
      return { ...(item ? { item } : {}), mode: out.mode };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/no personal facts/.test(msg)) {
        return { reason: 'No new facts about you to fold in yet.' };
      }
      if (/lock is busy/.test(msg)) {
        throw new PlaygroundBusy('Another process is writing derived memory. Try again in a moment.');
      }
      throw err;
    }
  }

  private item(
    u: UnifiedMemory<Meta>,
    full: boolean,
    distill?: { at?: string; pending: boolean; total: number; seen: number },
  ): MemoryItem {
    return {
      ...toItem(
        u,
        full,
        this.agent.editability(u),
        this.agent.explainRead(u),
        this.agent.sharingOf(u),
        this.agent.sharingEditability(u),
      ),
      ...(distill ? { distill } : {}),
    };
  }

  /**
   * Who the panel acts as and what that identity may do, plus the tier
   * glossary. Describes the panel's own identity, never a previewed agent's.
   */
  access(): AccessOverview {
    return {
      ...this.agent.identity(),
      singleMachine: this.agent.identity().roles.length === 0,
      permissions: this.agent.writePermissions(),
      tiers: VISIBILITY_TIERS.map((t) => ({ ...t })),
      matrix: ROLE_CAPABILITIES,
    };
  }

  /** New note in `folder`; returns the stored item. */
  async create(input: { content: string; folder?: string; draft?: boolean }): Promise<MemoryItem> {
    if (!input.content.trim()) throw new PlaygroundError('content is empty');
    const { id } = await this.agent.createNote(input);
    const item = await this.get(id);
    if (!item) throw new Error('note vanished after write');
    return item;
  }

  /**
   * A profile the user writes themselves. It is stored pinned (see `injectProfile`): automatic
   * forgetting skips it and the distilled persona never overwrites it, so what the user said
   * about themselves stays as written until they change it.
   */
  async createProfile(input: { content: string }): Promise<MemoryItem> {
    if (!input.content.trim()) throw new PlaygroundError('content is empty');
    const { id } = await this.agent.injectProfile(input.content);
    const item = await this.get(id);
    if (!item) throw new Error('profile vanished after write');
    return item;
  }

  /** Undefined = unknown or not permitted (same answer). A read-only memory is a caller error. */
  async update(
    id: string,
    patch: { content?: string; folder?: string; draft?: boolean },
  ): Promise<MemoryItem | undefined> {
    if (patch.content !== undefined && !patch.content.trim()) {
      throw new PlaygroundError('content is empty');
    }
    try {
      const done = await this.agent.update(id, patch);
      return done ? this.get(done.id) : undefined;
    } catch (err) {
      if (err instanceof ReadOnlyMemoryError) throw new PlaygroundError(err.message);
      throw err;
    }
  }

  /**
   * Replace who can read one memory. Undefined = unknown or not permitted (same
   * answer). A memory whose sharing is fixed is a caller error (400); a role that
   * forbids it surfaces as `WriteDeniedError` (403); a busy lock as `PlaygroundBusy`.
   */
  async setSharing(id: string, spec: SharingSpec): Promise<MemoryItem | undefined> {
    try {
      const done = await this.agent.setSharing(id, spec);
      if (!done) return undefined;
      if (done.busy)
        throw new PlaygroundBusy('another write is in progress, try again in a moment');
      return this.get(done.id);
    } catch (err) {
      if (err instanceof ReadOnlyMemoryError) throw new PlaygroundError(err.message);
      throw err;
    }
  }

  facets(opts: { tracks?: MemoryTrack[] } = {}) {
    return this.agent.facets(opts);
  }

  stats() {
    return this.agent.stats();
  }

  links(id: string) {
    return this.agent.linksOf(id);
  }

  /** Notes and documents as a graph of their `[[links]]`. */
  graph() {
    return this.agent.graphOf();
  }

  /** The graph around one note or document. Undefined = unknown or not permitted. */
  localGraph(id: string, depth?: number) {
    return this.agent.localGraphOf(id, depth !== undefined ? { depth } : {});
  }

  /** The chunks of one document as graph blocks. Undefined = unknown or not permitted. */
  blocks(id: string) {
    return this.agent.blocksOf(id);
  }

  /** Chunks matching `q`, for finding a block inside a document the graph keeps collapsed. */
  searchBlocks(q: string, limit?: number) {
    return this.agent.searchBlocks(q, limit !== undefined ? { limit } : {});
  }

  /** The document `id` belongs to, chunk by chunk. Undefined = unknown or not permitted. */
  document(id: string): Promise<MemoryDocument | undefined> {
    return this.agent.documentOf(id);
  }

  /**
   * True when something was removed; false for unknown *or* not permitted. Deleting
   * one section of an imported document removes the whole document, so no orphaned
   * sections are left behind.
   */
  async remove(id: string): Promise<boolean> {
    if (!(await this.agent.get(id))) return false;
    const doc = await this.agent.documentOf(id);
    const ids = doc?.chunks.flatMap((c) => (c.id ? [c.id] : [])) ?? [];
    const targets = ids.length > 1 ? ids : [id];
    const { rejected } = await this.agent.forget(targets);
    return !rejected.includes(id);
  }

  /**
   * Ingest one pasted / uploaded document as knowledge (same path as every other
   * entry). With `draft` it is kept as a note instead: readable and editable in the
   * panel, not recalled until the author adds it to the knowledge line.
   */
  async ingestText(input: {
    name: string;
    content: string;
    draft?: boolean;
  }): Promise<IngestKnowledgeResult> {
    const content = input.content.trim();
    if (!content) throw new PlaygroundError('content is empty');
    const name = input.name.trim().slice(0, 200) || 'untitled';
    if (input.draft) {
      const { id } = await this.agent.createNote({ content, draft: true });
      return {
        sources: 1,
        documentIds: [id],
        chunkIds: [],
        assetIds: [],
        skipped: 0,
        supersededIds: [],
        errors: [],
      };
    }
    return this.agent.ingestKnowledge(new TextSource(name, content));
  }
}

function toItem(
  u: UnifiedMemory<Meta>,
  full: boolean,
  edit: { editable: boolean; reason?: string; note?: string },
  access: { rule: string; reason: string },
  sharing: MemorySharing,
  sharingEdit: { editable: boolean; reason?: string },
): MemoryItem {
  const m = u.metadata;
  const sourceUri = m[SOURCE_URI_METADATA_KEY];
  const section = sectionRef(u.id, m);
  const stamp = m.contentUpdatedAt ?? m.ingestedAt;
  const truncated = !full && u.content.length > PREVIEW_CHARS;
  const folder = m[FOLDER_METADATA_KEY];
  const editNote = edit.reason ?? edit.note;
  return {
    id: u.id,
    track: u.track,
    layer: u.layer,
    // One section of a larger document is listed under the document's name, not its own breadcrumb.
    title:
      (section && (sectionDocName(m) ?? fileNameOf(sourceUri))) ||
      titleOf(u.content, m[TITLE_METADATA_KEY]),
    ...(section ? { sections: section.count } : {}),
    // The id a recall `sources` entry names for this document: its section family, or the memory itself.
    ...(u.track === 'knowledge' ? { docId: documentIdOf(u.id, m) } : {}),
    folder: typeof folder === 'string' ? normalizeFolder(folder) : '',
    tags: tagsOf(u),
    links: extractLinks(u.content),
    editable: edit.editable,
    ...(editNote ? { editNote } : {}),
    access,
    sharing,
    ...(u.layer !== 'L0' ? { derived: derivedInfo(m) } : {}),
    ...sessionRecap(m),
    ...(typeof m[WORKSPACE_METADATA_KEY] === 'string' && m[WORKSPACE_METADATA_KEY]
      ? { workspace: m[WORKSPACE_METADATA_KEY] as string }
      : {}),
    ...(u.kind === 'project-doc' && typeof m[PROJECT_DOC_NAME_METADATA_KEY] === 'string'
      ? {
          projectDoc: {
            name: m[PROJECT_DOC_NAME_METADATA_KEY] as string,
            truncated: m[PROJECT_DOC_TRUNCATED_METADATA_KEY] === true,
          },
        }
      : {}),
    sharingEditable: sharingEdit.editable,
    ...(sharingEdit.reason ? { sharingNote: sharingEdit.reason } : {}),
    content: truncated ? `${u.content.slice(0, PREVIEW_CHARS)}…` : u.content,
    truncated,
    ...(typeof sourceUri === 'string' && sourceUri ? { sourceUri } : {}),
    sourceIds: u.sourceIds,
    ...(u.agentId ? { agentId: u.agentId } : {}),
    ...(u.ownerUserId ? { ownerUserId: u.ownerUserId } : {}),
    ...(u.visibility ? { visibility: u.visibility } : {}),
    ...(u.kind ? { kind: u.kind } : {}),
    superseded: m[SUPERSEDED_BY_METADATA_KEY] != null,
    draft: m[DRAFT_METADATA_KEY] === true,
    ...(typeof stamp === 'number' ? { updatedAt: stamp } : {}),
  };
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function derivedInfo(m: Meta): DerivedInfo {
  const raw = m[HISTORY_METADATA_KEY];
  const history = (Array.isArray(raw) ? raw : [])
    .filter((h): h is HistoryEntry => !!h && typeof (h as HistoryEntry).content === 'string')
    .map((h) => ({
      content: h.content,
      at: typeof h.at === 'string' ? h.at : '',
      edited: h.edited === true,
    }));
  const scope = m[PERSONA_SCOPE_METADATA_KEY];
  const sessions = m[ORIGIN_SESSION_IDS_METADATA_KEY];
  return {
    proofCount: proofCountOf(m),
    sessionCount: Array.isArray(sessions) ? sessions.length : 0,
    workspaces: stringList(m[ORIGIN_WORKSPACES_METADATA_KEY]),
    trust: m[TRUST_METADATA_KEY] === 'untrusted' ? 'untrusted' : 'trusted',
    stale: m[STALE_METADATA_KEY] === true,
    ...(scope === 'user' || scope === 'agent' ? { scope } : {}),
    ...(typeof m.importance === 'number' ? { importance: m.importance } : {}),
    history,
  };
}

/** The recap distillation keeps on a session record: its title and the whole-session summary. */
function sessionRecap(m: Meta): { sessionTitle?: string; sessionSummary?: string } {
  const title = m[SESSION_TITLE_METADATA_KEY];
  const text = m[SESSION_SUMMARY_METADATA_KEY];
  return {
    ...(typeof title === 'string' && title ? { sessionTitle: title } : {}),
    ...(typeof text === 'string' && text ? { sessionSummary: text } : {}),
  };
}

export interface RecallInput {
  query: string;
  k?: number;
  tracks?: MemoryTrack[];
  /** Lets memories bound to this task through the ACL `task` channel be read. */
  taskId?: string;
  /** Draw only from these sources; each hit then says which one it matched. */
  sources?: RecallSource[];
}

/** Identity a trusted caller recalls as. The agent keeps no roster, so the caller supplies it. */
export interface RecallAs {
  userId: string;
  agentId: string;
  roles?: string[];
  memberships?: string[];
}

export interface RecallHit {
  id: string;
  track: MemoryTrack;
  layer: MemoryLayer;
  title: string;
  snippet: string;
  score: number;
  source?: string;
  tokenCount: number;
  ownerUserId?: string;
  /** Why this identity may read the hit: the ACL rule and reason. */
  access: { rule: string; reason: string };
  /** With `sources`: the source this hit fell under (index into the list that was sent). */
  matched?: SourceMatch;
  /** A knowledge hit that is one section of a document: the heading path of that section. */
  headingPath?: string[];
}

/** One memory handed to the agent whole, as the injection preview lists it. */
export interface InjectionItem {
  id: string;
  /** `persona`, `profile` or `project-understanding`. */
  kind: string;
  title: string;
  snippet: string;
  tokenCount: number;
  workspace?: string;
}

export interface RecallResult {
  identity: { agentId: string; userId: string };
  taskId?: string;
  hits: RecallHit[];
}

/** What `viewAs` hands back: reads only. No create / update / delete / ingest exists on it. */
export interface ReadOnlyBrowser {
  identity(): ReturnType<AgentMemory<Meta>['identity']>;
  list(input?: ListMemoriesInput): Promise<MemoryPage>;
  get(id: string): Promise<MemoryItem | undefined>;
  facets(opts?: { tracks?: MemoryTrack[] }): ReturnType<AgentMemory<Meta>['facets']>;
  stats(): ReturnType<AgentMemory<Meta>['stats']>;
  links(id: string): ReturnType<AgentMemory<Meta>['linksOf']>;
  document(id: string): Promise<MemoryDocument | undefined>;
  graph(): ReturnType<AgentMemory<Meta>['graphOf']>;
  blocks(id: string): ReturnType<AgentMemory<Meta>['blocksOf']>;
  localGraph(id: string, depth?: number): ReturnType<AgentMemory<Meta>['localGraphOf']>;
  searchBlocks(q: string, limit?: number): ReturnType<AgentMemory<Meta>['searchBlocks']>;
}
