// Client for the scheduler service (packages/scheduler). A separate backend from the
// memory agent: its own base path, token and acting user. Proxied by vite (/sched → :8790).
import { api } from './client';

const BASE = '/sched';
const TOKEN_KEY = 'so-sched.token';
const USER_KEY = 'so-sched.user';

/** Bearer token for a scheduler started with SO_SCHED_TOKEN. Tab-scoped on purpose. */
export const schedToken = {
  get: () => sessionStorage.getItem(TOKEN_KEY) ?? '',
  set: (t: string) =>
    t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY),
};

/** Who the panel acts as when it confirms, claims or pulls. Local mode has no login. */
export const schedUser = {
  get: () => localStorage.getItem(USER_KEY) ?? '',
  set: (u: string) => (u ? localStorage.setItem(USER_KEY, u) : localStorage.removeItem(USER_KEY)),
};

export interface AgentIdentity {
  userId: string;
  agentId: string;
}

let identity: Promise<AgentIdentity> | undefined;

/**
 * The person the memory agent runs as. The scheduler has no login of its own, so this is its
 * default acting user: both sides then name the same person, and a cloud id can replace it
 * here later. Cached on success only, so an agent that was down is asked again.
 */
export function agentIdentity(): Promise<AgentIdentity> {
  identity ??= api.whoami().then(
    (w) => ({ userId: w.userId, agentId: w.agentId }),
    (e) => {
      identity = undefined;
      throw e;
    },
  );
  return identity;
}

/** A hand-entered user wins; otherwise the agent's. Empty when neither is available. */
export async function actingUser(): Promise<string> {
  const typed = schedUser.get();
  if (typed) return typed;
  return agentIdentity().then(
    (i) => i.userId,
    () => '',
  );
}

export type TaskStatus =
  | 'pending_confirm'
  | 'assigned'
  | 'claimed'
  | 'running'
  | 'done'
  | 'rejected'
  | 'cancelled';

export interface Recommendation {
  user_id: string;
  reason: string;
  confidence: number;
  memory_ids: string[];
}

export interface Task {
  id: string;
  intake_id: string;
  parent_task_id: string | null;
  status: TaskStatus;
  title: string;
  description: string;
  assigned_user_id: string | null;
  memory_task_id: string | null;
  recommendations: Recommendation[];
  confirmed_by: string | null;
  confirmed_at: number | null;
  result: string | null;
  reason: string;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
  children: string[];
  /** Tasks it depends on that are not done. `dead` ones were rejected or cancelled and never will be. */
  blocked_by: { task_id: string; title: string; status: string; dead: boolean }[];
  flow?: { state: string; blockers: string[]; auto_requested: boolean; last_error?: string | null } | null;
}

export interface Intake {
  id: string;
  source_type: string;
  source_id: string | null;
  content: string;
  created_by: string | null;
  created_at: number;
  metadata: { analysis?: AnalysisState } & Record<string, unknown>;
}

export interface Assignment {
  id: string;
  task_id: string;
  assigned_to: string;
  status: 'pending_confirm' | 'assigned' | 'claimed';
  claimed_at: number | null;
  pulled_at: number | null;
}

/** The project a task is about. `key` is `host/owner/repo` like the memory's workspace; never a path. */
export interface TaskWorkspace {
  key: string;
  label: string;
}

/** The collection a task belongs to and how far it has got. Counts only. */
export interface TodoParent {
  id: string;
  title: string;
  open: boolean;
  workspace: TaskWorkspace | null;
  total: number;
  done: number;
}

/** The newest attempt on a task, so a row can say where it stands without loading the history. */
export interface LastAttempt {
  attempt: number;
  status: DispatchStatus;
  outcome: Dispatch['outcome'];
  count: number;
  target: string | null;
}

export interface Todo {
  assignment: Assignment;
  task: Task | null;
  parent: TodoParent | null;
  last_attempt: LastAttempt | null;
}

export const taskWorkspace = (t: Pick<Task, 'metadata'>): TaskWorkspace | undefined => {
  const w = t.metadata.workspace;
  return typeof w === 'object' && w !== null && typeof (w as TaskWorkspace).key === 'string'
    ? (w as TaskWorkspace)
    : undefined;
};

export interface Member {
  user_id: string;
  agent_id: string;
  display_name: string;
  roles: string[];
}

export interface GrantRequest {
  id: string;
  task_id: string;
  memory_id: string;
  owner_user_id: string;
  needed_by: string;
  reason: string;
  status: 'open' | 'granted' | 'dismissed';
  created_at: number;
}

export interface ContextItem {
  id: string;
  title: string;
  snippet: string;
  token_count: number;
  score: number;
  reason: string;
}

export interface MemoryPack {
  task_id: string;
  memory_task_id: string | null;
  items: ContextItem[];
  token_used: number;
  token_budget: number;
  dropped: number;
}

/** A digital employee its owner registered. The scheduler never returns its argv or url. */
export interface Executor {
  id: string;
  name: string;
  kind: 'command' | 'http' | 'agent';
  owner_user_id: string;
  /** Program name or host:port only. */
  target: string;
}

export type DispatchStatus = 'running' | 'settled' | 'lost';

export interface Dispatch {
  id: string;
  /** A short label of what ran it, such as "claude in app (read)". Never a path. */
  target: string | null;
  task_id: string;
  executor_id: string;
  owner_user_id: string;
  attempt: number;
  retry_of: string | null;
  status: DispatchStatus;
  outcome: 'succeeded' | 'failed' | 'cancelled' | 'handed_off' | null;
  lease_until: number | null;
  summary: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export type LocalAgent = 'claude' | 'codex';

/** Who does a task. Only records the choice; starting anything still asks and is checked again. */
export type RunPlan =
  | { kind: 'self' }
  | { kind: 'agent'; agent: LocalAgent; cwd: string; mode: 'read' | 'edit'; interactive?: boolean }
  | { kind: 'executor'; executor_id: string; auto?: boolean };

/** The memory a task's assignee reads through. No sources means everything they may read. */
export interface MemoryPlan {
  sources: Array<
    | { type: 'workspace'; workspace: string; layers?: Array<'L0' | 'L1' | 'L2'>; name?: string }
    | { type: 'document'; docId: string; sections?: string[][]; name?: string }
    | { type: 'project' | 'project-docs'; workspace: string; name?: string }
    | { type: 'lessons' | 'persona'; name?: string }
  >;
  k: number;
  budget: number;
  /** The saved chain this was copied from. Shown on the card; it does not change what is read. */
  chain?: { id: string; name: string };
}

/** What a task has saved about how it is read and who does it. Either may be missing: the default. */
export const taskPlans = (t: Pick<Task, 'metadata'>): { memory?: MemoryPlan; run?: RunPlan } => ({
  ...(isObj(t.metadata.memory_plan)
    ? { memory: t.metadata.memory_plan as unknown as MemoryPlan }
    : {}),
  ...(isObj(t.metadata.run_plan) ? { run: t.metadata.run_plan as unknown as RunPlan } : {}),
});
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export interface ExecutorInput {
  name: string;
  kind: 'command' | 'http' | 'agent';
  spec: {
    argv?: string[];
    cwd?: string;
    timeout_s?: number;
    env?: string[];
    url?: string;
    agent?: LocalAgent;
    mode?: 'read' | 'edit';
    model?: string;
  };
}

export interface LocalAgentInfo {
  id: LocalAgent;
  label: string;
  installed: boolean;
  version: string | null;
  program: string | null;
}

export interface LocalWorkspace {
  path: string;
  name: string;
  /** The installed agents that have worked in this folder before. */
  seen_by: LocalAgent[];
  last_used: number;
}

/** An agent open in a terminal right now. Its folder and age, nothing of what it is doing. */
export interface RunningSession {
  agent: LocalAgent;
  path: string;
  name: string;
  started_ago_s: number;
}

export interface LocalInfo {
  agents: LocalAgentInfo[];
  workspaces: LocalWorkspace[];
  running: RunningSession[];
  checked_at: number;
  /** False where the scheduler may not start programs on its own machine (the cloud profile). */
  can_run: boolean;
  /** Whether a terminal window can be opened for a hand-off (macOS only for now). */
  can_open_terminal: boolean;
}

export interface LocalChoice {
  agent: LocalAgent;
  cwd: string;
  mode: 'read' | 'edit';
  /** Open a terminal window with the task typed in, instead of running in the background. */
  interactive?: boolean;
}

/** Who the planner suggests for a subtask. Written by the scheduler's code, with a reason of counts and rules. */
export interface SuggestedPerson {
  user_id: string;
  confidence: number;
  reason: string;
  memory_ids: string[];
  role_match?: boolean;
  open_tasks?: number;
}

export interface AnalysisSubtask {
  key: string;
  title: string;
  description: string;
  acceptance: string[];
  depends_on: string[];
  needs?: string[];
  suggested?: SuggestedPerson[];
}

/** One finished step of the planner, written as it ends. Counts and flags only, never memory text. */
export interface PlanStep {
  role: 'recall' | 'analyst' | 'explorer' | 'decomposer' | 'matcher' | 'critic';
  round: number;
  ms: number;
  calls: number;
  [fact: string]: string | number | boolean;
}

export interface PlanIssue {
  kind: string;
  subtask: string | null;
  note: string;
}

export interface AnalysisResult {
  summary: string;
  assumptions: string[];
  questions: string[];
  acceptance: string[];
  needs_split: boolean;
  reason: string;
  degraded: boolean;
  subtasks: AnalysisSubtask[];
  /** Only a planner's result has the rest. */
  mode?: 'plan';
  rounds?: number;
  llm_calls?: number;
  budget?: number;
  converged?: boolean;
  open_issues?: PlanIssue[];
  workspace?: string | null;
  blocked?: boolean;
  explored?: number;
  trace?: PlanStep[];
}

export type AnalysisMode = 'quick' | 'agent' | 'plan';

export interface AnalysisState {
  mode: AnalysisMode;
  status: 'running' | 'ready' | 'failed';
  started_at: number;
  answers: string;
  /** Folder name only, never the full path. */
  folder?: string;
  agent?: LocalAgent;
  context_count?: number;
  result?: AnalysisResult;
  error?: string;
  /** A planner's project key and its progress so far, written after each role. */
  workspace?: string;
  budget?: number;
  trace?: PlanStep[];
}

export interface AnalysisOptions {
  quick: boolean;
  agent: boolean;
  /** The team planner needs an LLM. */
  plan: boolean;
  /** Whether the orchestrator can be asked about a task (needs an LLM). */
  orchestrate: boolean;
}

export type AttentionKind =
  | 'circuit_broken'
  | 'last_lost'
  | 'last_failed'
  | 'dependency_dead'
  | 'dependency_ready';

/** Found by plain rules, no LLM. Facts only: counts, ids and a short error. */
export interface AttentionSignal {
  task_id: string;
  title: string;
  kind: AttentionKind;
  facts: {
    failures?: number;
    limit?: number;
    attempts?: number;
    last_attempt?: number;
    last_outcome?: string | null;
    last_error?: string;
    waiting_on?: { task_id: string; title: string; status: string }[];
    depends_on?: string[];
  };
}

export type AdviceKind =
  | 'redispatch'
  | 'reassign'
  | 'hand_to_human'
  | 'dispatch_next'
  | 'ask_human'
  | 'wait';

export interface AdviceProposal {
  kind: AdviceKind;
  reason: string;
  to?: string;
  task_ids?: string[];
  question?: string;
}

export interface AdviceStep {
  step: number;
  tool?: string;
  propose?: string;
  note?: string;
  count?: number;
  ms?: number;
  unavailable?: boolean;
  error?: string;
}

export interface Advice {
  id: string;
  task_id: string;
  status: 'running' | 'open' | 'accepted' | 'dismissed' | 'failed';
  proposal: Partial<AdviceProposal>;
  trace: AdviceStep[];
  llm_calls: number;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface AdviseInput {
  agent?: LocalAgent;
  cwd?: string;
}

export interface AnalyzeInput {
  mode: AnalysisMode;
  answers?: string;
  agent?: LocalAgent;
  cwd?: string;
  /** A project key such as host/owner/repo, for the planner. */
  workspace?: string;
}

/** A project that can be attached to a requirement. Only a key and a label, never a folder path. */
export interface ProjectChoice {
  key: string;
  label: string;
  from: ('tasks' | 'this machine')[];
}

export interface SplitResult {
  needs_split: boolean;
  degraded: boolean;
  reason: string;
  tasks: Task[];
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = schedToken.get();
  const user = await actingUser();
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(user ? { 'x-so-sched-user': user } : {}),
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
const post = <T>(path: string, body: unknown = {}) => request<T>('POST', path, body);

const enc = encodeURIComponent;

export const sched = {
  intakes: () => get<{ items: Intake[] }>('/intakes'),
  submit: (content: string, eventPlan = false) =>
    post<{ intake: Intake; created: boolean }>('/intakes', { content, source_type: 'manual', ...(eventPlan ? { event_plan: true } : {}) }),
  pendingIntakes: () => get<{ items: Intake[] }>('/intakes?pending=1'),
  intake: (id: string) => get<Intake>(`/intakes/${enc(id)}`),
  discardIntake: (id: string) => request<{ deleted: string }>('DELETE', `/intakes/${enc(id)}`),
  analysisOptions: () => get<AnalysisOptions>('/analysis/options'),
  workspaces: () => get<{ items: ProjectChoice[] }>('/workspaces'),
  attention: () => get<{ user: string; items: AttentionSignal[] }>('/attention'),
  advice: (taskId?: string) =>
    get<{ items: Advice[] }>(`/advice${taskId ? `?task=${enc(taskId)}` : ''}`),
  advise: (taskId: string, input: AdviseInput = {}) =>
    post<Advice>(`/tasks/${enc(taskId)}/advise`, input),
  acceptAdvice: (id: string, executorId?: string) =>
    post<Advice>(`/advice/${enc(id)}/accept`, executorId ? { executor_id: executorId } : {}),
  dismissAdvice: (id: string) => post<Advice>(`/advice/${enc(id)}/dismiss`),
  analyze: (intakeId: string, input: AnalyzeInput) =>
    post<AnalysisState>(`/intakes/${enc(intakeId)}/analyze`, input),
  split: (intakeId: string) => post<SplitResult>(`/intakes/${enc(intakeId)}/split`),

  tasks: (q: { status?: TaskStatus; parent?: string } = {}) => {
    const qs = new URLSearchParams();
    if (q.status) qs.set('status', q.status);
    if (q.parent) qs.set('parent', q.parent);
    return get<{ items: Task[] }>(`/tasks${qs.size > 0 ? `?${qs}` : ''}`);
  },
  task: (id: string) => get<Task>(`/tasks/${enc(id)}`),
  confirm: (id: string, assignee: string) => post<Task>(`/tasks/${enc(id)}/confirm`, { assignee }),
  reassign: (id: string, assignee: string) =>
    post<Task>(`/tasks/${enc(id)}/reassign`, { assignee }),
  reject: (id: string, reason: string) => post<Task>(`/tasks/${enc(id)}/reject`, { reason }),
  cancel: (id: string, reason: string) => post<Task>(`/tasks/${enc(id)}/cancel`, { reason }),
  claim: (id: string) => post<Task>(`/tasks/${enc(id)}/claim`),
  complete: (id: string, result: string) => post<Task>(`/tasks/${enc(id)}/complete`, { result }),
  pull: (id: string, tokenBudget?: number) =>
    post<MemoryPack>(`/tasks/${enc(id)}/pull`, tokenBudget ? { token_budget: tokenBudget } : {}),

  /** Save how a task is read and who does it; `null` puts one back to the default, a missing key is left alone. */
  setPlan: (
    id: string,
    plan: { memory?: MemoryPlan | null; run?: RunPlan | null; workspace?: TaskWorkspace | null },
  ) => post<Task>(`/tasks/${enc(id)}/plan`, plan),

  createCollection: (title: string, workspace?: TaskWorkspace) =>
    post<Task>('/collections', { title, ...(workspace ? { workspace } : {}) }),
  addChild: (
    parentId: string,
    child: {
      title: string;
      description?: string;
      depends_on?: string[];
      workspace?: TaskWorkspace;
      assignee?: string;
    },
  ) => post<Task>(`/tasks/${enc(parentId)}/children`, child),
  setDependsOn: (id: string, dependsOn: string[]) =>
    post<Task>(`/tasks/${enc(id)}/depends`, { depends_on: dependsOn }),
  setCollectionOpen: (id: string, open: boolean) =>
    post<Task>(`/tasks/${enc(id)}/collection`, { open }),

  todos: () => get<{ user: string; items: Todo[] }>('/todos'),

  members: () => get<{ items: Member[] }>('/members'),
  addMember: (m: { user_id: string; agent_id: string; display_name?: string; roles?: string[] }) =>
    post<Member>('/members', m),
  removeMember: (userId: string) =>
    request<{ deleted: string }>('DELETE', `/members/${enc(userId)}`),

  grants: (owner?: string) =>
    get<{ items: GrantRequest[] }>(`/grants${owner ? `?owner=${enc(owner)}` : ''}`),
  resolveGrant: (id: string, status: 'granted' | 'dismissed') =>
    post<{ id: string; status: string }>(`/grants/${enc(id)}/${status}`),

  executors: () => get<{ items: Executor[] }>('/executors'),
  addExecutor: (e: ExecutorInput) => post<Executor>('/executors', e),
  removeExecutor: (id: string) => request<{ deleted: string }>('DELETE', `/executors/${enc(id)}`),

  local: (refresh = false) => get<LocalInfo>(`/local${refresh ? '?refresh=1' : ''}`),

  dispatch: (taskId: string, executorId: string) =>
    post<Dispatch>(`/tasks/${enc(taskId)}/dispatch`, { executor_id: executorId }),
  dispatchLocal: (taskId: string, choice: LocalChoice) =>
    post<Dispatch>(`/tasks/${enc(taskId)}/dispatch`, { local: choice }),
  dispatches: (taskId: string) => get<{ items: Dispatch[] }>(`/tasks/${enc(taskId)}/dispatches`),
  stopDispatch: (id: string) => post<Dispatch>(`/dispatches/${enc(id)}/stop`),

  health: () => get<{ ok: boolean }>('/healthz'),
};
