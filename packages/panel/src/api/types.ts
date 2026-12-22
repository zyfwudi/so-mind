// Types for the Recall Playground API (packages/agent `Playground`, /api/playground/*).
// Explain fields mirror the kernel RetrievalExplain (packages/mem/src/rag/retriever/types.ts).

export type FusionReasons = Record<
  string,
  { base: number; gapFactor: number; coverageFactor: number; raw: number; final: number }
>;

export interface QueryFeatures {
  wordCount: number;
  looksKeyword: boolean;
  looksQuestion: boolean;
}

/** One arm's evidence for one hit: its rank / raw score in that arm and the RRF term it added. */
export interface HitStreamContribution {
  rank: number;
  score: number;
  contribution: number;
}

/** Mirrors kernel RetrievalExplain. `fuseWeights` / `reasons` / `features` are query-level. */
export interface RetrievalExplain {
  winnerRoute: string;
  fuseWeights?: Record<string, number>;
  reasons?: FusionReasons;
  streams?: Record<string, HitStreamContribution>;
  features?: QueryFeatures;
}

export type MemoryTrack = 'episodic' | 'knowledge';

// --- Recall Playground (packages/agent `Playground`, /api/playground/*) -----

export type PlaygroundArm = 'vector' | 'fts' | 'graph_fts' | 'graph_expand';

export interface PlaygroundStatus {
  vectorEnabled: boolean;
  /** Configured but parked after an embedding transport failure; recall runs vectorless meanwhile. */
  vectorDegraded: boolean;
  embedder: string;
  dimensions: number;
  documents: number;
  chunks: number;
}

export interface ChatSettings {
  enabled: boolean;
  model: string;
  maxTokens: number;
}

/** `GET|PUT /api/settings/chat`: the AI distillation settings and what the environment pins. */
export interface ChatSettingsView {
  /** In force after environment overrides. */
  effective: ChatSettings;
  /** What the panel can change, saved in the store's config.json. */
  stored: ChatSettings;
  /** Fields the environment pins; the panel cannot change these. */
  locked: { enabled: boolean; model: boolean };
  limits: { maxTokensMin: number; maxTokensMax: number };
}

export interface PlaygroundDocument {
  id: string;
  name: string;
  track: MemoryTrack;
  chunks: number;
  chars: number;
  uploadedAt: string;
}

export interface PlaygroundRecallRequest {
  query: string;
  k?: number;
  arms?: PlaygroundArm[];
  weights?: Partial<Record<PlaygroundArm, number>>;
  adaptiveFusion?: boolean;
  ruleExpand?: boolean;
  tracks?: MemoryTrack[];
  compareArms?: boolean;
}

export interface PlaygroundHit {
  id: string;
  rank: number;
  score: number;
  source: string;
  track: MemoryTrack;
  docId?: string;
  docName?: string;
  chunkIndex?: number;
  chunkCount?: number;
  /** Heading breadcrumb of the chunk; indexed with it, not part of `text`. */
  headingPath?: string[];
  text: string;
  tokenCount: number;
  explain?: RetrievalExplain;
  /** Rank when each seed arm runs alone; null = not in that arm's pool. */
  armRanks?: Partial<Record<PlaygroundArm, number | null>>;
}

/** Query-level fusion setup, identical for every hit of one recall. */
export interface PlaygroundFusion {
  weights: Record<string, number>;
  reasons?: FusionReasons;
  features?: QueryFeatures;
}

export interface PlaygroundRecallResult {
  query: string;
  arms: PlaygroundArm[];
  fusion?: PlaygroundFusion;
  hits: PlaygroundHit[];
  tookMs: number;
}

// Memory browser API (packages/agent `MemoryBrowser`, /api/memories, /api/knowledge/ingest).

export type MemoryLayer = 'L0' | 'L1' | 'L2';

/** What the server shows of a distilled (L1 / L2) memory; absent on evidence. */
export interface DerivedInfo {
  /** Evidence it rests on, including any folded away by the writer's cap. */
  proofCount: number;
  sessionCount: number;
  /** Projects it was distilled from. */
  workspaces: string[];
  trust: 'trusted' | 'untrusted';
  /** A profile known to be out of date that could not be rebuilt. */
  stale: boolean;
  scope?: 'user' | 'agent';
  /** 0-100 score the distiller gave this fact; absent for beliefs written before scoring. */
  importance?: number;
  /** Earlier texts, oldest first. */
  history: Array<{ content: string; at: string; edited: boolean }>;
}

/** What the server holds for one project: its description and the instruction files as last read. */
export interface ProjectInfo {
  understanding?: MemoryItem;
  docs: MemoryItem[];
}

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
  /** The ACL rule that lets the current viewer read this memory, and why. */
  access: { rule: string; reason: string };
  /** Who can read it. */
  sharing: Sharing;
  /** Whether the viewer may change who can read it; `sharingNote` says why not. */
  sharingEditable: boolean;
  sharingNote?: string;
  derived?: DerivedInfo;
  /** Full body from `GET /memories/:id`; a short preview in list rows. */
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
  /** A note not added to the knowledge line: visible here, never recalled by agents. */
  draft: boolean;
  /** How many sections the document this row belongs to was cut into; absent for a single memory. */
  sections?: number;
  /** Knowledge only: the document this row belongs to, as a recall `sources` entry names it. */
  docId?: string;
  /** On a session record (L0) or a project memory: the project it belongs to. */
  workspace?: string;
  /** On a project file memory: which file it holds, and whether the text was cut to fit. */
  projectDoc?: { name: string; truncated: boolean };
  /** On a session record (L0): the title and whole-session summary distillation wrote for it. */
  sessionTitle?: string;
  sessionSummary?: string;
  /** On a session record: when it was last distilled, and whether text came in since (or it never was). */
  distill?: DistillState;
  updatedAt?: number;
}

/** How much of a session record distillation has read: characters folded in, of the characters now. */
export interface DistillState {
  at?: string;
  pending: boolean;
  total: number;
  seen: number;
}

/** `POST /sessions/:id/distill`: the session after reading its new part, and how many beliefs that made. */
export interface DistillResult {
  item: MemoryItem;
  created: number;
}

/** `POST /profiles/rebuild`: the rebuilt profile, or why nothing changed. */
export interface RebuildResult {
  item?: MemoryItem;
  mode?: 'first' | 'incremental';
  reason?: string;
}

export interface MemoryPage {
  items: MemoryItem[];
  total: number;
  offset: number;
  limit: number;
}

export interface ListMemoriesQuery {
  tracks?: MemoryTrack[];
  layers?: MemoryLayer[];
  q?: string;
  /** Only memories written by this agent. */
  agent?: string;
  /** Folder path; a trailing `/` includes subfolders; `''` = unfiled. */
  folder?: string;
  tag?: string;
  /** One row per imported document instead of one per section. */
  collapse?: 'sections';
  offset?: number;
  limit?: number;
}

export interface AgentFacet {
  id: string;
  count: number;
  latestAt?: number;
  /** The identity the panel itself acts as. */
  self: boolean;
}

export interface Facets {
  folders: Array<{ path: string; count: number }>;
  tags: Array<{ tag: string; count: number }>;
  agents: AgentFacet[];
}

export interface Whoami {
  agentId: string;
  userId: string;
  roles: string[];
  memberships: string[];
}

/** The tier a memory is readable under; `shared` is an untagged legacy memory. */
export type Tier = 'private' | 'team' | 'agent' | 'restricted' | 'task' | 'shared';

export type WriteAction =
  | 'write-team-tag'
  | 'set-visibility'
  | 'edit-restricted'
  | 'delete'
  | 'manage-members';

export interface AclDecision {
  allowed: boolean;
  rule: string;
  reason: string;
}

/** `GET /api/access`: the panel's identity, what it may write, and the rules. */
export interface AccessOverview extends Whoami {
  /** No roles assigned, so every write is allowed. */
  singleMachine: boolean;
  permissions: Record<WriteAction, AclDecision>;
  tiers: Array<{ id: Tier; summary: string }>;
  matrix: Record<string, Record<WriteAction, boolean | 'own'>>;
}

/** The whole sharing state to store; a channel left out is cleared. */
export interface SharingSpec {
  visibility: Exclude<Tier, 'shared'>;
  scopeTags: string[];
  allowAgents: string[];
  allowUsers: string[];
  allowRoles: string[];
  taskId?: string;
}

/** Who can read one memory. */
export interface Sharing {
  tier: Tier;
  /** False when the tier was inferred rather than set on the memory. */
  explicit: boolean;
  /** Every label that can read it: `user:`, `agent:`, `team:`, `role:`, `task:` or `*`. */
  principals: string[];
  scopeTags: string[];
  allowAgents: string[];
  allowUsers: string[];
  allowRoles: string[];
  taskId?: string;
}

/** One navigable piece of an imported document. */
export interface DocChunk {
  index: number;
  /** Memory id of the section; absent when re-derived from a document stored whole. */
  id?: string;
  headingPath: string[];
  text: string;
}

/** An imported document put back together; `active` is the chunk the requested id points at. */
export interface MemoryDocument {
  docId: string;
  chunks: DocChunk[];
  active: number;
}

/** `GET /api/memories/graph`: notes and documents joined by their `[[links]]`. */
export interface NoteGraph {
  nodes: Array<{
    id: string;
    title: string;
    /** `missing` is a `[[title]]` nothing matches yet. */
    type: 'note' | 'doc' | 'missing';
    draft: boolean;
    folder: string;
    links: number;
    /** Chunks the document was cut into; absent for a single piece. */
    blocks?: number;
    /** Can be opened into its blocks. */
    expandable?: boolean;
  }>;
  /** `fromBlock` / `toBlock` say which chunk of a document the link was written in / points at. */
  edges: Array<{ from: string; to: string; fromBlock?: number; toBlock?: number }>;
}

/** One chunk of a document, as the graph shows it once the document is opened. */
export interface GraphBlock {
  index: number;
  /** Memory id of the chunk when it is stored as its own memory; opens the document at that chunk. */
  memoryId?: string;
  title: string;
  /** Index of the parent heading's chunk, or -1 for a direct child of the document. */
  parent: number;
}

export interface DocBlocks {
  root: string;
  blocks: GraphBlock[];
}

export interface BlockHit {
  root: string;
  docTitle: string;
  index: number;
  title: string;
  memoryId?: string;
}

export interface NoteLinks {
  outgoing: Array<{ title: string; id?: string }>;
  backlinks: Array<{ id: string; title: string }>;
}

export interface KnowledgeIngestResult {
  sources: number;
  documentIds: string[];
  chunkIds: string[];
  assetIds: string[];
  skipped: number;
  supersededIds: string[];
  errors: Array<{ sourceUri?: string; message: string }>;
}

export interface MemoryStats {
  total: number;
  live: number;
  superseded: number;
  byTrack: Record<MemoryTrack, number>;
  byLayer: Record<MemoryLayer, number>;
  latestAt?: number;
}

/** One place a recall may draw from; the same shape the agent's `POST /api/recall` takes. */
export type RecallSource =
  | { type: 'workspace'; workspace: string; layers?: MemoryLayer[] }
  | { type: 'document'; docId: string; sections?: string[][] }
  | { type: 'project'; workspace: string }
  | { type: 'project-docs'; workspace: string }
  | { type: 'lessons' }
  | { type: 'persona' };

/** `POST /api/recall`: a read-only try of what an agent would be handed. */
export interface RecallRequest {
  query: string;
  k?: number;
  tracks?: MemoryTrack[];
  sources?: RecallSource[];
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
  access: { rule: string; reason: string };
  /** Which of the request's sources this hit fell under (index into `sources`). */
  matched?: { index: number; type: RecallSource['type'] };
  /** On a knowledge hit that is one section of a document. */
  headingPath?: string[];
}

export interface RecallResponse {
  identity: { agentId: string; userId: string };
  hits: RecallHit[];
}

/** How the persona and the current project's description reach an agent: whole every turn, or only when the query finds them. */
export type InjectionMode = 'inject' | 'recall';

export interface InjectionSettings {
  persona: InjectionMode;
  project: InjectionMode;
}

/** `GET|PUT /settings/injection`. */
export interface InjectionSettingsView {
  settings: InjectionSettings;
  defaults: InjectionSettings;
}

/** One memory an agent is handed whole, from `GET /injection`. */
export interface InjectionItem {
  id: string;
  /** `persona`, `profile` or `project-understanding`. */
  kind: string;
  title: string;
  snippet: string;
  tokenCount: number;
  workspace?: string;
}

export interface InjectionPreview {
  settings?: InjectionSettings;
  items: InjectionItem[];
}
