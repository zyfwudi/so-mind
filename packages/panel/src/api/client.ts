import type {
  AccessOverview,
  BlockHit,
  ChatSettings,
  ChatSettingsView,
  DocBlocks,
  Facets,
  KnowledgeIngestResult,
  ListMemoriesQuery,
  MemoryDocument,
  DistillResult,
  MemoryItem,
  ProjectInfo,
  RebuildResult,
  MemoryPage,
  MemoryStats,
  MemoryTrack,
  NoteGraph,
  NoteLinks,
  PlaygroundDocument,
  PlaygroundRecallRequest,
  PlaygroundRecallResult,
  PlaygroundStatus,
  InjectionPreview,
  InjectionSettings,
  InjectionSettingsView,
  RecallRequest,
  RecallResponse,
  SharingSpec,
  Whoami,
} from './types';

// Thin fetch client for the playground API (packages/agent/src/playground).
// Base is proxied to the agent server via vite.config.ts (/api → :8787).
const BASE = '/api';
const TOKEN_KEY = 'so-mind.token';
const LEGACY_TOKEN_KEY = 'so-memory.token';

/** Bearer token for an agent server started with SO_MIND_PLAYGROUND_TOKEN. Tab-scoped on purpose. */
export const authToken = {
  get: () => sessionStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(LEGACY_TOKEN_KEY) ?? '',
  set: (t: string) => {
    if (t) sessionStorage.setItem(TOKEN_KEY, t);
    else sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  },
};

const VIEWER_KEY = 'so-mind.viewer';
const LEGACY_VIEWER_KEY = 'so-memory.viewer';
const viewerListeners = new Set<() => void>();

/**
 * "Viewing as" another agent (read-only). Held in sessionStorage so a reload keeps
 * the preview, and only ever attached to GET requests: the server refuses any
 * write that names a viewer, so a stale tab cannot write while the banner says
 * otherwise.
 */
export const viewer = {
  get: (): string => sessionStorage.getItem(VIEWER_KEY) ?? sessionStorage.getItem(LEGACY_VIEWER_KEY) ?? '',
  set: (agentId: string) => {
    if (agentId) sessionStorage.setItem(VIEWER_KEY, agentId);
    else sessionStorage.removeItem(VIEWER_KEY);
    sessionStorage.removeItem(LEGACY_VIEWER_KEY);
    for (const l of viewerListeners) l();
  },
  subscribe: (cb: () => void) => {
    viewerListeners.add(cb);
    return () => {
      viewerListeners.delete(cb);
    };
  },
};

/** Thrown instead of sending a write while a read-only preview is active. */
export class PreviewReadOnlyError extends Error {
  constructor() {
    super('Read-only preview. Exit the preview to make changes.');
  }
}

/**
 * Surface the server's `{ error }` message instead of a bare status code.
 *
 * While previewing as another agent, every non-GET is refused here, before it is
 * sent. The server also refuses writes that name a viewer, but this client never
 * attaches the viewer header to a write, so without this guard a write issued
 * during a preview would go out as the panel's own identity and succeed.
 * `asSelf` skips the viewer header for reads that must describe the panel itself.
 */
async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  opts: { asSelf?: boolean } = {},
): Promise<T> {
  if (method !== 'GET' && viewer.get()) throw new PreviewReadOnlyError();
  const token = authToken.get();
  const as = method === 'GET' && !opts.asSelf ? viewer.get() : '';
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(as ? { 'x-so-mind-as': as } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const detail = await res
      .json()
      .then((j: { error?: string }) => j.error)
      .catch(() => undefined);
    throw new Error(detail ?? `${method} ${path} → ${res.status}`);
  }
  return res.json() as Promise<T>;
}

const get = <T>(path: string) => request<T>('GET', path);
const post = <T>(path: string, body: unknown) => request<T>('POST', path, body);
const patch = <T>(path: string, body: unknown) => request<T>('PATCH', path, body);
const put = <T>(path: string, body: unknown) => request<T>('PUT', path, body);

function memoriesQuery(q: ListMemoriesQuery): string {
  const p = new URLSearchParams();
  if (q.tracks?.length) p.set('track', q.tracks.join(','));
  if (q.layers?.length) p.set('layer', q.layers.join(','));
  if (q.q) p.set('q', q.q);
  if (q.agent) p.set('agent', q.agent);
  if (q.folder !== undefined) p.set('folder', q.folder);
  if (q.tag) p.set('tag', q.tag);
  if (q.collapse) p.set('collapse', q.collapse);
  if (q.offset) p.set('offset', String(q.offset));
  if (q.limit) p.set('limit', String(q.limit));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const api = {
  // --- Memories / Knowledge -------------------------------------------------
  listMemories: (q: ListMemoriesQuery = {}) => get<MemoryPage>(`/memories${memoriesQuery(q)}`),
  whoami: () => get<Whoami>('/whoami'),
  /** Always the panel's own identity, even while previewing another agent. */
  access: () => request<AccessOverview>('GET', '/access', undefined, { asSelf: true }),
  /** The agents the panel's own person can see, regardless of any active preview. */
  agents: () =>
    request<Facets>('GET', '/memories/facets', undefined, { asSelf: true }).then((f) => f.agents),
  facets: (tracks?: MemoryTrack[]) =>
    get<Facets>(`/memories/facets${tracks?.length ? `?track=${tracks.join(',')}` : ''}`),
  stats: () => get<MemoryStats>('/memories/stats'),
  memoryLinks: (id: string) => get<NoteLinks>(`/memories/${encodeURIComponent(id)}/links`),
  noteGraph: () => get<NoteGraph>('/memories/graph'),
  localGraph: (id: string, depth: 1 | 2) =>
    get<NoteGraph & { centre: string; depth: number; truncated: boolean }>(
      `/memories/${encodeURIComponent(id)}/graph?depth=${depth}`,
    ),
  docBlocks: (id: string) => get<DocBlocks>(`/memories/${encodeURIComponent(id)}/blocks`),
  searchBlocks: (q: string) =>
    get<{ hits: BlockHit[] }>(`/memories/graph/search?q=${encodeURIComponent(q)}&limit=30`),
  memoryDocument: (id: string) =>
    get<MemoryDocument>(`/memories/${encodeURIComponent(id)}/document`),
  createNote: (note: { content: string; folder?: string; draft?: boolean }) =>
    post<MemoryItem>('/memories', note),
  /** A profile you write: pinned, never rewritten or forgotten automatically. */
  createProfile: (content: string) => post<MemoryItem>('/profiles', { content }),
  /** Read-only try of a recall; with `sources` it draws only from those and says which each hit matched. */
  recall: (req: RecallRequest) => post<RecallResponse>('/recall', req),
  /** Read only the text added to a session since its last distill, and turn it into beliefs. */
  distillSession: (id: string) =>
    post<DistillResult>(`/sessions/${encodeURIComponent(id)}/distill`, {}),
  /** One project: its description and its CLAUDE.md / AGENTS.md as last read. */
  getProject: (key: string) => get<ProjectInfo>(`/workspace?key=${encodeURIComponent(key)}`),
  /** A description you wrote for the project. */
  saveProjectUnderstanding: (key: string, content: string) =>
    post<MemoryItem>('/workspace/understanding', { key, content }),
  /** Have the model describe the project from its sessions and instruction files. */
  generateProjectUnderstanding: (key: string) =>
    post<{ item: MemoryItem; mode: 'first' | 'update' }>('/workspace/understanding/generate', {
      key,
    }),
  /** Fold new facts about you into the distilled profile now, instead of waiting for the threshold. */
  rebuildProfile: () => post<RebuildResult>('/profiles/rebuild', {}),
  updateMemory: (id: string, p: { content?: string; folder?: string; draft?: boolean }) =>
    patch<MemoryItem>(`/memories/${encodeURIComponent(id)}`, p),
  /** Replace who can read a memory. Sent alone: the server refuses it mixed with a text edit. */
  setSharing: (id: string, sharing: SharingSpec) =>
    patch<MemoryItem>(`/memories/${encodeURIComponent(id)}`, { sharing }),
  getMemory: (id: string) => get<MemoryItem>(`/memories/${encodeURIComponent(id)}`),
  deleteMemory: (id: string) =>
    request<{ removed: number }>('DELETE', `/memories/${encodeURIComponent(id)}`),
  ingestKnowledge: (doc: { name: string; content: string; draft?: boolean }) =>
    post<KnowledgeIngestResult>('/knowledge/ingest', doc),

  // --- Settings -------------------------------------------------------------
  chatSettings: () =>
    request<ChatSettingsView>('GET', '/settings/chat', undefined, { asSelf: true }),
  saveChatSettings: (s: ChatSettings) => put<ChatSettingsView>('/settings/chat', s),
  injectionSettings: () =>
    request<InjectionSettingsView>('GET', '/settings/injection', undefined, { asSelf: true }),
  saveInjectionSettings: (s: InjectionSettings) =>
    put<InjectionSettingsView>('/settings/injection', s),
  /**
   * What an agent in `workspace` is handed whole on every turn. Under the saved setting, or under
   * `trial` (never saved) to see what a different setting would do.
   */
  injectionPreview: (workspace?: string, trial?: Partial<InjectionSettings>) => {
    const p = new URLSearchParams();
    if (workspace) p.set('workspace', workspace);
    if (trial?.persona) p.set('persona', trial.persona);
    if (trial?.project) p.set('project', trial.project);
    const q = p.toString();
    return request<InjectionPreview>('GET', `/injection${q ? `?${q}` : ''}`, undefined, {
      asSelf: true,
    });
  },

  // --- Recall Playground ----------------------------------------------------
  playgroundStatus: () => get<PlaygroundStatus>('/playground/status'),
  playgroundDocuments: () => get<PlaygroundDocument[]>('/playground/documents'),
  playgroundUpload: (doc: { name: string; content: string; track?: 'episodic' | 'knowledge' }) =>
    post<PlaygroundDocument>('/playground/documents', doc),
  playgroundDelete: (id: string) =>
    request<{ removed: number }>('DELETE', `/playground/documents/${encodeURIComponent(id)}`),
  playgroundRecall: (req: PlaygroundRecallRequest) =>
    post<PlaygroundRecallResult>('/playground/recall', req),
};
