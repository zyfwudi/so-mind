import type {
  RecallScope,
  Summarizer,
  PersonaSummarizer,
  ProjectSummarizer,
  EntityExtractor,
  AgentMemoryOptions,
  AgentRememberInput,
} from './types.js';
import { DRAFT_METADATA_KEY, KIND_PROFILE, KIND_SESSION_RAW } from './types.js';
import { sha256Fingerprint } from '@so-memory/mem';
import type { InjectionSettings } from '../injection-settings.js';
import {
  type DocumentInterface,
  type ForgetStore,
  type ForgettableMemory,
  type GraphStore,
  type Memory,
  type MemoryLayer,
  type MemoryTrack,
  type RetentionStore,
  type TextSplitter,
  LayeredMemory,
  GRAPH_STUB_METADATA_KEY,
  PRINCIPALS_METADATA_KEY,
} from '@so-memory/mem';
import {
  type HydrateDeps,
  type HydrateFullOptions,
  type UnifiedMemory,
  hydrateFull,
  hydrateShallow,
} from '../unified.js';
import { CaptureDedup } from '../capture.js';
import {
  FOLDER_METADATA_KEY,
  TITLE_KEY,
  extractLinks,
  extractRefs,
  tagsOf,
  titleKey,
  titleOf,
} from '../notes/parse.js';
import { MULTIVECTOR_PARENT_PREFIX } from '../retrieval.js';
import { blockLabels, neighbourhood, resolveAnchor, structureParents } from '../knowledge/graph.js';
import {
  type DocChunk,
  fileNameOf,
  sectionBody,
  sectionDocName,
  sectionHeadingPath,
  sectionRef,
  splitForView,
} from '../knowledge/sections.js';
import {
  type AclContext,
  type AclDecision,
  type MemoryAcl,
  type MemorySharing,
  type WriteAction,
  type WriteTarget,
  authorizeWrite as authorizeWriteFn,
  callerPrincipals,
  decideRead,
  effectiveVisibility,
  principalsOf,
} from '../acl.js';
import type { FactExtractor } from '../structured-fact.js';
import type { ReflectionExtractor } from '../distill-llm.js';
import type { BeliefExtractor } from '../beliefs.js';

export class AgentMemoryCore<M extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * Whether this instance has a vector arm. Readable so callers that pass the
   * facade directly as an `ingestKnowledge` target get the same lane decision
   * the method itself makes (see `KnowledgeTarget.vectorEnabled`).
   */
  readonly vectorEnabled: boolean;

  protected readonly memory: Memory<M>;

  /** Layered view over the kernel — owns layer tagging / filtering / drill-down. */
  protected readonly layered: LayeredMemory<M>;

  protected readonly agentId: string;

  /** Scope labels this agent can see across agentId boundaries (layer 2). */
  private readonly memberships: ReadonlySet<string>;

  /** Person identity (axis ① User); defaults to agentId in single-machine mode. */
  protected readonly userId: string;

  /** Default workspace for captures and notes that do not name one. */
  protected readonly workspace: string | undefined;

  /** Roles held across teams (axis ③); empty → single-machine write mode. */
  private readonly roles: readonly string[];

  protected readonly summarizer: Summarizer<M> | undefined;

  protected readonly personaSummarizer: PersonaSummarizer<M> | undefined;

  protected readonly projectSummarizer: ProjectSummarizer | undefined;

  protected readonly factExtractor: FactExtractor<M> | undefined;

  protected readonly beliefExtractor: BeliefExtractor | undefined;

  protected readonly reflectionExtractor: ReflectionExtractor<M> | undefined;

  protected readonly graph: GraphStore | undefined;

  protected readonly entityExtractor: EntityExtractor | undefined;

  protected readonly forgetLedger: ForgetStore<ForgettableMemory> | undefined;

  protected readonly retentionStore: RetentionStore | undefined;

  protected readonly redactOnWrite: boolean;

  protected readonly dedup: CaptureDedup | undefined;

  protected readonly degradeOnEmbeddingFailure: boolean;

  /**
   * Mirrors the kernel `Memory`'s splitter. The bulk path must prewarm the
   * *chunk* texts the store will embed, not the whole parent — the kernel's
   * `remember` splits before embedding, so prewarming only the parent would
   * miss every cache entry and silently degrade to one request per chunk.
   */
  protected readonly splitter: TextSplitter | undefined;

  constructor(opts: AgentMemoryOptions<M>) {
    this.splitter = opts.memory.splitter;
    this.memory = opts.memory;
    this.vectorEnabled = !!(opts.memory.vectorStore && opts.memory.embedder);
    this.layered = new LayeredMemory<M>(opts.memory);
    this.agentId = opts.agentId;
    // Set for O(1) intersection tests + natural dedup.
    this.memberships = new Set(opts.memberships ?? []);
    // userId defaults to agentId → "instance == person", the pre-ACL semantics.
    this.userId = opts.userId ?? opts.agentId;
    this.workspace = opts.workspace;
    this.roles = opts.roles ?? [];
    this.summarizer = opts.summarizer;
    this.personaSummarizer = opts.personaSummarizer;
    this.projectSummarizer = opts.projectSummarizer;
    this.factExtractor = opts.factExtractor;
    this.beliefExtractor = opts.beliefExtractor;
    this.reflectionExtractor = opts.reflectionExtractor;
    this.graph = opts.graph;
    this.entityExtractor = opts.entityExtractor;
    this.forgetLedger = opts.forgetLedger;
    this.retentionStore = opts.retentionStore;
    this.redactOnWrite = opts.redactOnWrite ?? true;
    this.dedup = opts.dedup
      ? new CaptureDedup(typeof opts.dedup === 'object' ? opts.dedup : {})
      : undefined;
    this.degradeOnEmbeddingFailure = opts.degradeOnEmbeddingFailure ?? true;
    this.injectionPolicy = opts.injectionPolicy;
  }

  /** Read on every injection, so a change made in the panel applies to the next turn. */
  protected readonly injectionPolicy: (() => InjectionSettings) | undefined;

  /**
   * Stable ids of the two project memories: external singletons per (user, project), so writing
   * again replaces the earlier text instead of piling up. The user id is part of the hash so two
   * people sharing one store never overwrite each other.
   */
  protected projectUnderstandingId(workspace: string): string {
    return sha256Fingerprint(`${this.userId} ${workspace}`, 'proj_');
  }

  protected projectDocId(workspace: string, name: string): string {
    return sha256Fingerprint(`${this.userId} ${workspace} ${name}`, 'projdoc_');
  }

  /**
   * Fetch one memory as a fully-hydrated `UnifiedMemory` (the `hydrateFull`
   * facade). Reads the parent doc from the doc store, then aggregates stats /
   * retention / (optional) relations. Returns undefined when the id is unknown.
   */
  async get(
    id: string,
    opts: HydrateFullOptions & { scope?: RecallScope; sessionId?: string; taskId?: string } = {},
  ): Promise<UnifiedMemory<M> | undefined> {
    const { scope = 'agent', sessionId, taskId, ...hydrateOpts } = opts;
    const u = await this.getRaw(id, hydrateOpts);
    // A denied id looks exactly like an unknown one: knowing an id is not
    // permission to read it, and the answer must not reveal that it exists.
    if (!u || !this.passesScope(u, scope, sessionId, taskId)) return undefined;
    return u;
  }

  /**
   * Every parent memory this caller may read, in store order. Sub-vector views are
   * skipped; a denied row is dropped exactly like an unknown one. Full scan of the
   * doc store (local SQLite, no index on these fields), so it backs inspection and
   * the panel, not a hot path.
   */
  private async scanReadable(
    scope: RecallScope,
    sessionId: string | undefined,
  ): Promise<UnifiedMemory<M>[]> {
    const ds = this.memory.docStore;
    if (typeof ds.listAll !== 'function') return [];
    const out: UnifiedMemory<M>[] = [];
    for await (const [id, doc] of ds.listAll()) {
      const meta = doc.metadata as Record<string, unknown>;
      if (meta.parentId !== undefined || meta.chunkIndex !== undefined) continue;
      const u = hydrateShallow<M>(doc, { id, score: 1, source: 'list' });
      if (this.passesScope(u, scope, sessionId)) out.push(u);
    }
    return out;
  }

  /** Browse memories this caller may read, newest first. Backs the panel's memory list. */
  async list(
    opts: {
      tracks?: MemoryTrack[];
      layers?: MemoryLayer[];
      /** Case-insensitive substring match on content. */
      text?: string;
      /** Exact folder, or a folder prefix when it ends with `/`. `''` = unfiled. */
      folder?: string;
      /** Memories carrying this `#tag` (lowercase, no `#`). */
      tag?: string;
      /** Only memories written by this agent. Filters what is readable; never widens it. */
      agent?: string;
      /** List a sectioned import once (its first section) instead of once per section. */
      collapseSections?: boolean;
      offset?: number;
      limit?: number;
      scope?: RecallScope;
      sessionId?: string;
    } = {},
  ): Promise<{ items: UnifiedMemory<M>[]; total: number }> {
    const needle = opts.text?.trim().toLowerCase();
    const matched: Array<{ u: UnifiedMemory<M>; at: number }> = [];
    for (const u of await this.scanReadable(opts.scope ?? 'agent', opts.sessionId)) {
      if (opts.collapseSections && (sectionRef(u.id, u.metadata)?.index ?? 0) > 0) continue;
      if (opts.tracks && !opts.tracks.includes(u.track)) continue;
      if (opts.layers && !opts.layers.includes(u.layer)) continue;
      if (needle && !u.content.toLowerCase().includes(needle)) continue;
      if (opts.folder !== undefined && !inFolder(readFolder(u.metadata), opts.folder)) continue;
      if (opts.tag !== undefined && !tagsOf(u).includes(opts.tag)) continue;
      if (opts.agent !== undefined && u.agentId !== opts.agent) continue;
      matched.push({ u, at: stampOf(u.metadata) });
    }
    matched.sort((a, b) => b.at - a.at || a.u.id.localeCompare(b.u.id));
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
    return {
      items: matched.slice(offset, offset + limit).map((m) => m.u),
      total: matched.length,
    };
  }

  /**
   * One imported document put back together for reading. Sections of a sectioned
   * import are joined in order (only those this caller may read); a document stored
   * whole is re-split with the ingest splitter; anything else is a single chunk.
   * `active` is the chunk `id` itself points at. Unknown and denied ids both return
   * undefined.
   */
  async documentOf(
    id: string,
    opts: { scope?: RecallScope; sessionId?: string } = {},
  ): Promise<{ docId: string; chunks: DocChunk[]; active: number } | undefined> {
    const all = await this.scanReadable(opts.scope ?? 'agent', opts.sessionId);
    const self = all.find((u) => u.id === id);
    if (!self) return undefined;
    const ref = sectionRef(self.id, self.metadata);
    if (ref) {
      const parts = all
        .map((u) => ({ u, r: sectionRef(u.id, u.metadata) }))
        .filter((p) => p.r?.docId === ref.docId)
        .sort((a, b) => (a.r?.index ?? 0) - (b.r?.index ?? 0));
      const chunks = parts.map((p, i) => {
        const headingPath = sectionHeadingPath(p.u.metadata);
        return {
          index: i,
          id: p.u.id,
          headingPath,
          text: sectionBody(p.u.content, headingPath),
        };
      });
      return {
        docId: ref.docId,
        chunks,
        active: Math.max(
          0,
          parts.findIndex((p) => p.u.id === id),
        ),
      };
    }
    if (self.id.startsWith(MULTIVECTOR_PARENT_PREFIX)) {
      return { docId: self.id, chunks: await splitForView(self.content), active: 0 };
    }
    return {
      docId: self.id,
      chunks: [{ index: 0, headingPath: [], text: self.content }],
      active: 0,
    };
  }

  /** Folder and tag counts over everything this caller may read (superseded versions excluded). */
  async facets(
    opts: { scope?: RecallScope; sessionId?: string; tracks?: MemoryTrack[] } = {},
  ): Promise<{
    folders: Array<{ path: string; count: number }>;
    tags: Array<{ tag: string; count: number }>;
    /** Agents that wrote memory this caller can read, with their latest activity. */
    agents: Array<{ id: string; count: number; latestAt?: number; self: boolean }>;
  }> {
    const folders = new Map<string, number>();
    const tags = new Map<string, number>();
    const agents = new Map<string, { count: number; latestAt: number }>();
    for (const u of await this.scanReadable(opts.scope ?? 'agent', opts.sessionId)) {
      if (u.metadata.supersededBy != null) continue;
      if (opts.tracks && !opts.tracks.includes(u.track)) continue;
      if (u.agentId) {
        const a = agents.get(u.agentId) ?? { count: 0, latestAt: 0 };
        a.count++;
        a.latestAt = Math.max(a.latestAt, stampOf(u.metadata));
        agents.set(u.agentId, a);
      }
      const folder = readFolder(u.metadata);
      if (folder) folders.set(folder, (folders.get(folder) ?? 0) + 1);
      for (const t of tagsOf(u)) tags.set(t, (tags.get(t) ?? 0) + 1);
    }
    const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;
    return {
      folders: [...folders].map(([path, count]) => ({ path, count })).sort(byCount),
      tags: [...tags].map(([tag, count]) => ({ tag, count })).sort(byCount),
      agents: [...agents]
        .map(([id, a]) => ({
          id,
          count: a.count,
          ...(a.latestAt > 0 ? { latestAt: a.latestAt } : {}),
          self: id === this.agentId,
        }))
        .sort((x, y) => Number(y.self) - Number(x.self) || (y.latestAt ?? 0) - (x.latestAt ?? 0)),
    };
  }

  /**
   * Memories whose recorded owner is not this person, found by scanning the doc
   * store directly. They are invisible to `list()` (the ACL hides them), which is
   * exactly why a migration needs this raw view. Returns ids with the agent that
   * wrote each, so a rewrite can be done as that agent. Read-only.
   */
  protected async scanForeignOwned(
    isLegacy: (owner: string, agentId: string | undefined) => boolean,
  ): Promise<Array<{ id: string; owner: string; agentId: string }>> {
    const ds = this.memory.docStore;
    if (typeof ds.listAll !== 'function') return [];
    const out: Array<{ id: string; owner: string; agentId: string }> = [];
    for await (const [id, doc] of ds.listAll()) {
      const meta = doc.metadata as Record<string, unknown>;
      if (meta.parentId !== undefined || meta.chunkIndex !== undefined) continue;
      const owner = meta.ownerUserId;
      const agentId = meta.agentId;
      if (typeof owner !== 'string' || typeof agentId !== 'string') continue;
      if (owner === this.userId) continue;
      if (isLegacy(owner, agentId)) out.push({ id, owner, agentId });
    }
    return out;
  }

  /** Who this facade is, for the panel's "viewing as" banner and access page. */
  identity(): { agentId: string; userId: string; roles: string[]; memberships: string[] } {
    return {
      agentId: this.agentId,
      userId: this.userId,
      roles: [...this.roles],
      memberships: [...this.memberships],
    };
  }

  /**
   * What this caller may do to its own memories, one explainable decision per
   * write action. No roles → every action is allowed as `single-machine`.
   */
  writePermissions(): Record<WriteAction, AclDecision> {
    const actions: WriteAction[] = [
      'write-team-tag',
      'set-visibility',
      'edit-restricted',
      'delete',
      'manage-members',
    ];
    const out = {} as Record<WriteAction, AclDecision>;
    for (const action of actions) out[action] = this.authorizeWrite({ action, isOwnMemory: true });
    return out;
  }

  /** Who can read this memory: the effective tier, its ACL fields, and the reader labels. */
  sharingOf(u: UnifiedMemory<M>): MemorySharing {
    const acl = this.toMemoryAcl(u);
    return {
      tier: effectiveVisibility(acl),
      explicit: u.visibility !== undefined,
      principals: principalsOf(acl),
      scopeTags: u.scopeTags ?? [],
      allowAgents: u.allowAgents ?? [],
      allowUsers: u.allowUsers ?? [],
      allowRoles: u.allowRoles ?? [],
      ...(u.taskId !== undefined ? { taskId: u.taskId } : {}),
    };
  }

  /** Counts over everything this caller may read. Superseded versions are counted apart, not in `byTrack` / `byLayer`. */
  async stats(opts: { scope?: RecallScope; sessionId?: string } = {}): Promise<{
    total: number;
    live: number;
    superseded: number;
    byTrack: Record<MemoryTrack, number>;
    byLayer: Record<MemoryLayer, number>;
    latestAt?: number;
  }> {
    const out = {
      total: 0,
      live: 0,
      superseded: 0,
      byTrack: { episodic: 0, knowledge: 0 } as Record<MemoryTrack, number>,
      byLayer: { L0: 0, L1: 0, L2: 0 } as Record<MemoryLayer, number>,
      latestAt: undefined as number | undefined,
    };
    for (const u of await this.scanReadable(opts.scope ?? 'agent', opts.sessionId)) {
      out.total++;
      if (u.metadata.supersededBy != null) {
        out.superseded++;
        continue;
      }
      out.live++;
      out.byTrack[u.track]++;
      out.byLayer[u.layer]++;
      const at = stampOf(u.metadata);
      if (at > (out.latestAt ?? 0)) out.latestAt = at;
    }
    const { latestAt, ...rest } = out;
    return latestAt !== undefined ? { ...rest, latestAt } : rest;
  }

  /**
   * Outgoing `[[links]]` of one memory and the memories linking to it. A title
   * resolves to the most recently updated readable memory carrying it, so a
   * backlink is only reported when the link really lands on this memory.
   * Unknown and denied ids both return undefined.
   */
  async linksOf(
    id: string,
    opts: { scope?: RecallScope; sessionId?: string } = {},
  ): Promise<
    | {
        outgoing: Array<{ title: string; id?: string }>;
        backlinks: Array<{ id: string; title: string }>;
      }
    | undefined
  > {
    const all = (await this.scanReadable(opts.scope ?? 'agent', opts.sessionId)).filter(
      (u) => u.metadata.supersededBy == null,
    );
    const self = all.find((u) => u.id === id);
    if (!self) return undefined;
    const titleToId = new Map<string, { id: string; at: number }>();
    const titles = new Map<string, string>();
    for (const u of all) {
      const title = titleOf(u.content, u.metadata[TITLE_KEY]);
      titles.set(u.id, title);
      const at = stampOf(u.metadata);
      for (const key of linkKeys(u.metadata, title)) {
        const cur = titleToId.get(key);
        if (!cur || at > cur.at) titleToId.set(key, { id: u.id, at });
      }
    }
    const outgoing = extractLinks(self.content).map((title) => {
      const hit = titleToId.get(titleKey(title));
      return hit && hit.id !== id ? { title, id: hit.id } : { title };
    });
    const backlinks: Array<{ id: string; title: string }> = [];
    for (const u of all) {
      if (u.id === id) continue;
      const lands = extractLinks(u.content).some((t) => titleToId.get(titleKey(t))?.id === id);
      if (lands) backlinks.push({ id: u.id, title: titles.get(u.id) ?? '' });
    }
    return { outgoing, backlinks };
  }

  /**
   * Readable knowledge memories grouped into documents: a sectioned import is one
   * document whatever its section count, anything else is a document of one chunk.
   * Chunks are in reading order, and `root` (the first readable chunk) is the id the
   * graph uses for the document as a whole.
   */
  private knowledgeDocs(all: UnifiedMemory<M>[]): KnowledgeDoc<M>[] {
    const byKey = new Map<string, Array<{ u: UnifiedMemory<M>; at: number }>>();
    for (const u of all) {
      if (u.track !== 'knowledge' || u.metadata.supersededBy != null) continue;
      const ref = sectionRef(u.id, u.metadata);
      const key = ref ? ref.docId : u.id;
      const list = byKey.get(key);
      const entry = { u, at: ref?.index ?? 0 };
      if (list) list.push(entry);
      else byKey.set(key, [entry]);
    }
    const out: KnowledgeDoc<M>[] = [];
    for (const list of byKey.values()) {
      list.sort((a, b) => a.at - b.at);
      const chunks = list.map((e) => e.u);
      const head = chunks[0] as UnifiedMemory<M>;
      const sectioned = sectionRef(head.id, head.metadata) !== undefined;
      const paths = chunks.map((c) => sectionHeadingPath(c.metadata));
      const title =
        (sectioned
          ? (sectionDocName(head.metadata) ?? fileNameOf(head.metadata.sourceUri))
          : undefined) ?? titleOf(head.content, head.metadata[TITLE_KEY]);
      out.push({
        root: head.id,
        title,
        head,
        chunks,
        paths,
        bodies: chunks.map((c, i) => sectionBody(c.content, paths[i])),
        whole: head.id.startsWith(MULTIVECTOR_PARENT_PREFIX),
        note: head.kind === 'note',
      });
    }
    return out;
  }

  /**
   * The knowledge graph, one node per note and per imported document, from links people
   * wrote: `[[Title]]`, `[[Title#Heading]]` and relative markdown links, in notes and in
   * documents alike. A link to a heading inside a sectioned document says which chunk
   * (`toBlock`), and a link written inside one says which chunk it came from
   * (`fromBlock`), so the page can show the connection on the exact block once the
   * document is expanded. A `[[title]]` nothing matches becomes a `missing` node; a
   * markdown link nothing matches is dropped, since it is usually a website route rather
   * than a document that should exist. Nothing is extracted or inferred, and
   * conversations are not part of it.
   */
  async graphOf(opts: { scope?: RecallScope; sessionId?: string } = {}): Promise<GraphPayload> {
    const docs = this.knowledgeDocs(await this.scanReadable(opts.scope ?? 'agent', opts.sessionId));
    const byTitle = new Map<string, { doc: KnowledgeDoc<M>; at: number }>();
    for (const d of docs) {
      const at = stampOf(d.head.metadata);
      for (const key of linkKeys(d.head.metadata, d.title)) {
        const cur = byTitle.get(key);
        if (!cur || at > cur.at) byTitle.set(key, { doc: d, at });
      }
    }

    const degree = new Map<string, number>();
    const bump = (id: string) => degree.set(id, (degree.get(id) ?? 0) + 1);
    const seen = new Set<string>();
    const edges: GraphPayload['edges'] = [];
    const missing = new Map<string, string>();
    for (const d of docs) {
      for (let i = 0; i < d.chunks.length; i++) {
        for (const ref of extractRefs(d.bodies[i] as string)) {
          const hit = byTitle.get(titleKey(ref.target))?.doc;
          let to: string;
          let toBlock: number | undefined;
          if (hit) {
            if (hit === d) continue;
            to = hit.root;
            if (ref.anchor && hit.chunks.length > 1) toBlock = resolveAnchor(hit.paths, ref.anchor);
          } else if (ref.via === 'wiki') {
            to = `missing:${titleKey(ref.target)}`;
            missing.set(to, ref.target);
          } else {
            continue;
          }
          const fromBlock = d.chunks.length > 1 ? i : undefined;
          const key = `${d.root}\n${to}\n${fromBlock ?? ''}\n${toBlock ?? ''}`;
          if (seen.has(key)) continue;
          seen.add(key);
          edges.push({
            from: d.root,
            to,
            ...(fromBlock !== undefined ? { fromBlock } : {}),
            ...(toBlock !== undefined ? { toBlock } : {}),
          });
          bump(d.root);
          bump(to);
        }
      }
    }

    const nodes: GraphPayload['nodes'] = docs.map((d) => {
      const folder = d.head.metadata[FOLDER_METADATA_KEY];
      const expandable = d.chunks.length > 1 || (d.whole && !d.note);
      return {
        id: d.root,
        title: d.title,
        type: d.note ? 'note' : 'doc',
        draft: d.head.metadata[DRAFT_METADATA_KEY] === true,
        folder: typeof folder === 'string' ? folder : '',
        links: degree.get(d.root) ?? 0,
        ...(d.chunks.length > 1 ? { blocks: d.chunks.length } : {}),
        ...(expandable ? { expandable: true } : {}),
      };
    });
    for (const [id, title] of missing) {
      nodes.push({
        id,
        title,
        type: 'missing',
        draft: false,
        folder: '',
        links: degree.get(id) ?? 0,
      });
    }
    return { nodes, edges };
  }

  /**
   * The part of the graph around one note or document: what it links to and what links to
   * it, `depth` links out (1 or 2), at most 60 nodes. `id` may be any chunk of a document;
   * the document is the centre. Unknown and denied ids both return undefined.
   */
  async localGraphOf(
    id: string,
    opts: { depth?: number; scope?: RecallScope; sessionId?: string } = {},
  ): Promise<(GraphPayload & { centre: string; depth: number; truncated: boolean }) | undefined> {
    const doc = await this.documentOf(id, opts);
    if (!doc) return undefined;
    const centre = doc.chunks[0]?.id ?? doc.docId;
    const g = await this.graphOf(opts);
    const depth = Math.min(Math.max(Math.trunc(opts.depth ?? 1), 1), 2);
    const part = neighbourhood(g.nodes, g.edges, centre, depth);
    if (!part) return undefined;
    // Edges keep their block numbers, so the page can still tell which section a link is from.
    return {
      nodes: part.nodes,
      edges: g.edges.filter((e) => part.edges.some((p) => p.from === e.from && p.to === e.to)),
      centre,
      depth: part.depth,
      truncated: part.truncated,
    };
  }

  /**
   * The chunks of one document as graph blocks: title, and the chunk that is its parent
   * heading (-1 when it hangs straight off the document). `root` is the id the graph
   * uses for the document. Unknown and denied ids both return undefined.
   */
  async blocksOf(
    id: string,
    opts: { scope?: RecallScope; sessionId?: string } = {},
  ): Promise<{ root: string; blocks: GraphBlock[] } | undefined> {
    const doc = await this.documentOf(id, opts);
    if (!doc) return undefined;
    const parents = structureParents(doc.chunks.map((c) => c.headingPath));
    const titles = blockLabels(
      doc.chunks.map((c) => c.headingPath),
      doc.chunks.map((c) => c.text),
    );
    const blocks = doc.chunks.map((c, i) => ({
      index: i,
      ...(c.id ? { memoryId: c.id } : {}),
      title: titles[i] as string,
      parent: parents[i] ?? -1,
    }));
    return { root: doc.chunks[0]?.id ?? doc.docId, blocks };
  }

  /** Chunks whose heading or title contains `q`, for finding a block inside a collapsed document. */
  async searchBlocks(
    q: string,
    opts: { scope?: RecallScope; sessionId?: string; limit?: number } = {},
  ): Promise<{
    hits: Array<{
      root: string;
      docTitle: string;
      index: number;
      title: string;
      memoryId?: string;
    }>;
  }> {
    const needle = q.trim().toLowerCase();
    if (!needle) return { hits: [] };
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 200), 1), 1000);
    const hits: Array<{
      root: string;
      docTitle: string;
      index: number;
      title: string;
      memoryId?: string;
    }> = [];
    const docs = this.knowledgeDocs(await this.scanReadable(opts.scope ?? 'agent', opts.sessionId));
    for (const d of docs) {
      if (d.chunks.length < 2) continue;
      const titles = blockLabels(d.paths, d.bodies);
      for (let i = 0; i < d.chunks.length && hits.length < limit; i++) {
        const title = titles[i] as string;
        if (
          !title.toLowerCase().includes(needle) &&
          !(d.paths[i] as string[]).some((h) => h.toLowerCase().includes(needle))
        )
          continue;
        hits.push({
          root: d.root,
          docTitle: d.title,
          index: i,
          title,
          ...(sectionRef(
            (d.chunks[i] as UnifiedMemory<M>).id,
            (d.chunks[i] as UnifiedMemory<M>).metadata,
          )
            ? { memoryId: (d.chunks[i] as UnifiedMemory<M>).id }
            : {}),
        });
      }
      if (hits.length >= limit) break;
    }
    return { hits };
  }

  /**
   * Whether the panel may rewrite this memory in place. Raw conversation evidence
   * and documents imported with sub-vectors stay read-only; derived layers are
   * editable but a later consolidation can rewrite them (the old text is kept).
   */
  editability(
    u: UnifiedMemory<M>,
  ): { editable: true; note?: string } | { editable: false; reason: string } {
    if (u.layer === 'L0' && u.track === 'episodic') {
      return {
        editable: false,
        reason: 'Conversation evidence is never rewritten. It can only be deleted.',
      };
    }
    if (u.id.startsWith(MULTIVECTOR_PARENT_PREFIX)) {
      return { editable: false, reason: 'Imported with sub-vectors. Copy it into a note to edit.' };
    }
    if (sectionRef(u.id, u.metadata)) {
      return {
        editable: false,
        reason: 'One section of an imported document. Copy it into a note to edit.',
      };
    }
    if (u.kind === KIND_SESSION_RAW) {
      return { editable: false, reason: 'Short-term session buffer.' };
    }
    // A rewrite re-stamps ownership, so another agent's memory is never edited in place.
    const isOwn = u.agentId === undefined || u.agentId === this.agentId;
    if (!isOwn) return { editable: false, reason: 'Owned by another agent.' };
    if (!this.authorizeWrite({ action: 'delete', isOwnMemory: isOwn }).allowed) {
      return { editable: false, reason: 'You do not have permission to change this memory.' };
    }
    if (u.kind === KIND_PROFILE) {
      return {
        editable: true,
        note: 'A profile you wrote. It is never rewritten or forgotten automatically; the previous text is kept in history.',
      };
    }
    if (u.layer !== 'L0') {
      return {
        editable: true,
        note: 'Derived memory: the next consolidation may rewrite it. The previous text is kept in history.',
      };
    }
    return { editable: true };
  }

  /**
   * Whether the caller may change WHO CAN READ this memory. Looser than
   * `editability` on ownership (the person who owns it may reshare what any of
   * their agents wrote, since the text is not touched) and stricter on role: the
   * role matrix's `set-visibility` must allow it. Sub-vector parents and the
   * short-term buffer are never reshared.
   */
  sharingEditability(
    u: UnifiedMemory<M>,
  ): { editable: true } | { editable: false; reason: string } {
    if (u.id.startsWith(MULTIVECTOR_PARENT_PREFIX)) {
      return {
        editable: false,
        reason: 'Imported with sub-vectors. Copy it into a note to change sharing.',
      };
    }
    if (u.kind === KIND_SESSION_RAW)
      return { editable: false, reason: 'Short-term session buffer.' };
    const mine =
      u.ownerUserId !== undefined ? u.ownerUserId === this.userId : u.agentId === this.agentId;
    if (!mine)
      return { editable: false, reason: 'Only the owner can change who can read this memory.' };
    const d = this.authorizeWrite({ action: 'set-visibility', isOwnMemory: true });
    if (!d.allowed)
      return { editable: false, reason: `Your role cannot change visibility (${d.reason}).` };
    return { editable: true };
  }

  /**
   * ACL-free fetch for internal chains (distill, persona promotion, ledger
   * bookkeeping) that read their own sources. Never expose this to callers that
   * hand ids in from outside.
   */
  private async getRaw(
    id: string,
    opts: HydrateFullOptions = {},
  ): Promise<UnifiedMemory<M> | undefined> {
    const doc = await this.memory.docStore.get(id);
    if (!doc) return undefined;
    // No recall hit here (direct fetch), so no score/source. Force the id in
    // case the stored doc.id differs from the lookup key.
    const base: UnifiedMemory<M> = { ...hydrateShallow<M>(doc), id };
    return hydrateFull<M>(base, this.hydrateDeps(), opts);
  }

  /**
   * Batch read by id through the ACL. Denied and unknown ids are both dropped
   * silently (no throw, no distinguishing signal).
   */
  protected async readableByIds(
    ids: string[],
    ctx: { scope: RecallScope; sessionId?: string; taskId?: string },
  ): Promise<DocumentInterface<M>[]> {
    if (ids.length === 0) return [];
    const docs = await this.loadByIds(ids);
    return docs.filter((d) =>
      this.passesScope(
        hydrateShallow<M>(d, { id: d.id ?? '', score: 1, source: 'expand' }),
        ctx.scope,
        ctx.sessionId,
        ctx.taskId,
      ),
    );
  }

  protected hydrateDeps(): HydrateDeps {
    return {
      stats: this.memory.stats,
      forgetLedger: this.forgetLedger,
      graph: this.graph,
    };
  }

  /**
   * Whether a memory passes the isolation scope. A memory passes the ownership
   * check when it's untagged (shared), owned by this agent, or shared to this
   * agent via a scopeTag ∈ memberships (layer 2 directed sharing — an additive
   * channel, not a rewrite of the owner rule). Under `'session'` scope a memory
   * additionally passes only if it has no sessionId or a matching one. Reads the
   * promoted `UnifiedMemory` fields (§2.3) rather than re-parsing metadata.
   */
  /**
   * Whether a memory passes the isolation scope — now a thin adapter over the
   * pure {@link decideRead}. Projects the `UnifiedMemory` into a `MemoryAcl` and
   * this agent into an `AclContext`, then returns the boolean verdict. The
   * additive OR chain, private strictness and session narrowing all live in
   * `acl.ts` so they're unit-testable without a store. Use {@link explainRead}
   * for the reason.
   */
  protected passesScope(
    u: UnifiedMemory<M>,
    scope: RecallScope,
    sessionId: string | undefined,
    taskId?: string,
  ): boolean {
    // A graph stub is ownerless text synthesized from other sources' relations;
    // `isUntagged` would otherwise read it as shared. Isolation off still admits it.
    if (
      scope !== 'none' &&
      (u.metadata as Record<string, unknown> | undefined)?.[GRAPH_STUB_METADATA_KEY] === true
    ) {
      return false;
    }
    return decideRead(this.toMemoryAcl(u), this.aclContext(scope, sessionId, taskId)).allowed;
  }

  /**
   * Explainable read decision for one already-projected memory: the verdict
   * plus which rule fired and why (moat — ACL as auditable as recall/forget).
   * Pass `taskId` to evaluate the `task` grant as the caller would see it while
   * working that task; omitted → the task channel stays closed.
   */
  explainRead(
    u: UnifiedMemory<M>,
    scope: RecallScope = 'agent',
    sessionId?: string,
    taskId?: string,
  ): AclDecision {
    return decideRead(this.toMemoryAcl(u), this.aclContext(scope, sessionId, taskId));
  }

  /**
   * The caller half of the storage pre-filter, as a spreadable query fragment.
   * Empty when isolation is off (`scope: 'none'`). The per-row `decideRead` check
   * still runs afterwards; this only stops unreadable rows leaving the store.
   */
  protected principalsClause(
    scope: RecallScope,
    sessionId: string | undefined,
    taskId: string | undefined,
  ): { principals?: string[] } {
    const principals = callerPrincipals(this.aclContext(scope, sessionId, taskId));
    return principals === undefined ? {} : { principals };
  }

  /**
   * Derive `metadata.principals` from the ACL fields about to be written. Always
   * overwrites: a caller-supplied `principals` is never trusted, since it would
   * let a writer widen a row's pre-filter reach beyond its real ACL.
   */
  protected stampPrincipals(metadata: M): M {
    const acl = this.toMemoryAcl(hydrateShallow<M>({ id: '', pageContent: '', metadata }));
    return { ...metadata, [PRINCIPALS_METADATA_KEY]: principalsOf(acl) } as M;
  }

  /** Project a UnifiedMemory into the ACL-relevant subset acl.ts consumes. */
  private toMemoryAcl(u: UnifiedMemory<M>): MemoryAcl {
    return {
      ...(u.agentId !== undefined ? { ownerAgentId: u.agentId } : {}),
      ...(u.ownerUserId !== undefined ? { ownerUserId: u.ownerUserId } : {}),
      ...(u.visibility !== undefined ? { visibility: u.visibility } : {}),
      ...(u.scopeTags ? { scopeTags: u.scopeTags } : {}),
      ...(u.allowAgents ? { allowAgents: u.allowAgents } : {}),
      ...(u.allowUsers ? { allowUsers: u.allowUsers } : {}),
      ...(u.allowRoles ? { allowRoles: u.allowRoles } : {}),
      ...(u.taskId !== undefined ? { taskId: u.taskId } : {}),
      // L1/L2 are cross-session by nature; a legacy L1 that still carries
      // `sessionId` (written before provenance moved to `originSessionIds`)
      // must not be session-narrowed. Only L0 keeps its session binding.
      ...(u.sessionId !== undefined && u.layer !== 'L1' && u.layer !== 'L2'
        ? { sessionId: u.sessionId }
        : {}),
    };
  }

  /** Build the caller-side ACL context for a recall. */
  private aclContext(
    scope: RecallScope,
    sessionId: string | undefined,
    taskId?: string,
  ): AclContext {
    return {
      agentId: this.agentId,
      userId: this.userId,
      roles: this.roles as string[],
      memberships: this.memberships,
      scope,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    };
  }

  /**
   * Write-side authorization decision (§8), explainable. Single-machine (no
   * roles) → always allowed. Public so callers/UI can preview whether an action
   * would be permitted before attempting it.
   */
  authorizeWrite(target: WriteTarget): AclDecision {
    return authorizeWriteFn({ roles: this.roles as string[] }, target);
  }

  /**
   * Guard the `remember` write path. A `remember` that shares into a scope or
   * sets an ACL field is a `write-team-tag`; a plain private write needs no
   * authorization. Throws with the explained reason when the role matrix denies.
   */
  protected assertWriteAuthorized(input: AgentRememberInput<M>): void {
    const sharesOrRestricts =
      (input.scopeTags && input.scopeTags.length > 0) ||
      (input.visibility && input.visibility !== 'private') ||
      (input.allowAgents && input.allowAgents.length > 0) ||
      (input.allowUsers && input.allowUsers.length > 0) ||
      (input.allowRoles && input.allowRoles.length > 0) ||
      // A bare taskId is a sharing act too: the additive `task` channel grants
      // read to every agent on that task, so it needs the same authorization.
      Boolean(input.taskId);
    if (!sharesOrRestricts) return;
    const decision = this.authorizeWrite({ action: 'write-team-tag', isOwnMemory: true });
    if (!decision.allowed) {
      throw new Error(`AgentMemory: write denied (${decision.rule}): ${decision.reason}`);
    }
  }

  protected requireGraph(): GraphStore {
    if (!this.graph) {
      throw new Error('AgentMemory: graph is required for rememberWithEntities');
    }
    return this.graph;
  }

  protected async loadByIds(ids: string[]): Promise<DocumentInterface<M>[]> {
    const loaded = await this.memory.docStore.mget(ids);
    return loaded.filter((d): d is DocumentInterface<M> => !!d);
  }
}

/** `contentUpdatedAt`, else the ingest stamp; 0 when neither is a number. */
function stampOf(meta: Record<string, unknown>): number {
  const v = meta.contentUpdatedAt ?? meta.ingestedAt;
  return typeof v === 'number' ? v : 0;
}

function readFolder(meta: Record<string, unknown>): string {
  const v = meta[FOLDER_METADATA_KEY];
  return typeof v === 'string' ? v : '';
}

/** `''` matches unfiled; `a/` matches `a` and everything under it; otherwise exact. */
function inFolder(folder: string, wanted: string): boolean {
  if (wanted === '') return folder === '';
  if (wanted.endsWith('/')) {
    const base = wanted.slice(0, -1);
    return folder === base || folder.startsWith(wanted);
  }
  return folder === wanted;
}

/**
 * Names a link may use for a memory: its title, and for an imported file the file name
 * too, with and without the extension (`[[tree.md]]`, `[[tree]]`, `[x](tree.md)`), since
 * a one-section document is titled by its heading and a markdown link drops the `.md`.
 */
function linkKeys(meta: Record<string, unknown>, title: string): string[] {
  const file = sectionDocName(meta) ?? fileNameOf(meta.sourceUri);
  const bare = file?.replace(/\.(md|markdown)$/i, '');
  return [
    ...new Set([
      titleKey(title),
      ...(file ? [titleKey(file)] : []),
      ...(bare ? [titleKey(bare)] : []),
    ]),
  ];
}

/** One node of the knowledge graph. */
export interface GraphNodeOut {
  id: string;
  title: string;
  type: 'note' | 'doc' | 'missing';
  draft: boolean;
  folder: string;
  links: number;
  /** Chunks the document was cut into; absent for a single piece. */
  blocks?: number;
  /** Can be opened into its blocks (`GET /api/memories/:id/blocks`). */
  expandable?: boolean;
}

export interface GraphPayload {
  nodes: GraphNodeOut[];
  edges: Array<{ from: string; to: string; fromBlock?: number; toBlock?: number }>;
}

export interface GraphBlock {
  index: number;
  /** Memory id of the chunk, when it is stored as its own memory. */
  memoryId?: string;
  title: string;
  /** Index of the parent heading's chunk, or -1 for a direct child of the document. */
  parent: number;
}

interface KnowledgeDoc<M extends Record<string, unknown>> {
  root: string;
  title: string;
  head: UnifiedMemory<M>;
  chunks: UnifiedMemory<M>[];
  paths: string[][];
  bodies: string[];
  /** Stored whole (`par_`), so its chunks are derived rather than stored. */
  whole: boolean;
  note: boolean;
}
