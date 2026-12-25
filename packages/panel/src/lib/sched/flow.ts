import type {
  Executor,
  LastAttempt,
  MemoryPlan,
  RunPlan,
  Task,
  TaskWorkspace,
} from '../../api/sched';
import { taskPlans, taskWorkspace } from '../../api/sched';
import {
  type ChainEdge,
  type ChainGraph,
  type ChainNode,
  type Connect,
  NODE_H,
  NODE_W,
  emptyChain,
} from '../chain/graph';
import type { NodeRun } from '../chain/read';
import { shortPath } from './local';
import { attentionText, stageOf } from './stage';

const COL = NODE_W + 44;
const ROW = NODE_H + 28;
const PAD = 12;

const AGENT = { claude: 'Claude Code', codex: 'Codex' } as const;

/** Who does a task, in a word or two. */
export function doerName(run: RunPlan | undefined, executors: readonly Executor[]): string {
  if (!run || run.kind === 'self') return 'Me';
  if (run.kind === 'agent') return AGENT[run.agent];
  return executors.find((e) => e.id === run.executor_id)?.name ?? 'Digital employee';
}

/** A run plan is complete enough to save: an agent needs a folder, a digital employee must be chosen. */
export const runReady = (run: RunPlan): boolean =>
  run.kind === 'self' || (run.kind === 'agent' ? run.cwd.trim() !== '' : run.executor_id !== '');

/** What a run plan reads as: its title and one line under it. */
export function runSummary(
  run: RunPlan,
  executors: readonly Executor[],
): { title: string; sub: string } {
  if (run.kind === 'self') return { title: 'Me', sub: 'You do it yourself' };
  if (run.kind === 'agent') {
    return {
      title: AGENT[run.agent],
      sub: run.cwd
        ? `${shortPath(run.cwd)} · ${run.mode === 'edit' ? 'may edit' : 'read only'}`
        : 'Choose a folder',
    };
  }
  const e = executors.find((x) => x.id === run.executor_id);
  return { title: e?.name ?? 'Digital employee', sub: e ? `${e.target}${run.auto ? ' · Auto once' : ''}` : 'Choose one' };
}

/** How many sources and which chain a task reads through, for the line under its title. */
export function chainLine(memory: MemoryPlan | undefined): string {
  if (!memory) return 'Default chain';
  return memory.chain?.name || 'Saved chain';
}

/** One task as the flow chart sees it. */
export interface FlowTask {
  task: Task;
  /** Only the tasks assigned to the viewer have an assignment and attempts. */
  mine: boolean;
  pulled: boolean;
  last: LastAttempt | null;
}

export type Part = 'chain' | 'task' | 'doer';

/** The three nodes of one task have ids of the form `<task id>:chain`, `:task` and `:doer`. */
export const nodeId = (taskId: string, part: Part): string => `${taskId}:${part}`;
export function splitNodeId(id: string): { taskId: string; part: Part } | undefined {
  const i = id.lastIndexOf(':');
  const part = id.slice(i + 1);
  return i > 0 && (part === 'chain' || part === 'task' || part === 'doer')
    ? { taskId: id.slice(0, i), part }
    : undefined;
}

export interface Workflow {
  graph: ChainGraph;
  /** The state of each node, in the form the chart already draws (done, working, failed, waiting). */
  runs: Map<string, NodeRun>;
  /** Plain words on each node: its title and the line under it. */
  lines: Map<string, { title: string; sub: string }>;
  /** Tasks the viewer does not own: shown, not configurable. */
  foreign: Set<string>;
}

const runOf = (ft: FlowTask): NodeRun => {
  const task = ft.task;
  if (task.status === 'done') return { state: 'ok', message: 'Done' };
  if (task.status === 'rejected' || task.status === 'cancelled') {
    return { state: 'skipped', message: task.status === 'rejected' ? 'Rejected' : 'Cancelled' };
  }
  const stage = stageOf({
    assignment: { pulled_at: ft.pulled ? 1 : null } as never,
    task,
    last_attempt: ft.last,
  });
  if (stage.attention) return { state: 'error', message: attentionText(stage.attention) };
  // Claimed or being worked on: someone has it in hand, so it shows as in progress.
  if (ft.last?.status === 'running' || task.status === 'running' || task.status === 'claimed') {
    return { state: 'running', message: stage.label };
  }
  return { state: 'idle', message: stage.label };
};

/**
 * The workflow of a collection as the flow chart draws it. Each task is three nodes in a row: the
 * memory chain it reads through, the task, and who does it. A task that waits for another has the
 * other's "does the work" linked to its own "memory chain". Tasks are listed in the order added.
 */
export function workflowGraph(
  collectionId: string,
  title: string,
  items: readonly FlowTask[],
  executors: readonly Executor[],
): Workflow {
  const tasks = items.map((i) => i.task);
  const nodes: ChainNode[] = [];
  const runs = new Map<string, NodeRun>();
  const lines = new Map<string, { title: string; sub: string }>();
  const foreign = new Set<string>();
  const ids = new Set(tasks.map((t) => t.id));
  const edges: ChainEdge[] = [];
  const link = (from: string, to: string) => edges.push({ id: `${from}>${to}`, from, to });

  // One row per task, in the order they were added. A task can only wait for earlier ones, so every
  // "waits for" link runs downwards, and the whole workflow fits the width of the page.
  for (const [row, ft] of items.entries()) {
    const t = ft.task;
    const x = PAD;
    const y = PAD + row * ROW;
    const plans = taskPlans(t);
    const state = runOf(ft);
    const [c, k, w] = [nodeId(t.id, 'chain'), nodeId(t.id, 'task'), nodeId(t.id, 'doer')];
    nodes.push(
      { id: c, kind: 'chain', x, y },
      { id: k, kind: 'task', x: x + COL, y },
      { id: w, kind: 'doer', x: x + 2 * COL, y },
    );
    const mem = plans.memory;
    lines.set(c, {
      title: ft.mine ? chainLine(mem) : 'Not yours',
      sub: ft.mine
        ? mem
          ? `${mem.sources.length} source${mem.sources.length === 1 ? '' : 's'} · best ${mem.k}`
          : 'Everything you may read'
        : 'Only the owner sees it',
    });
    lines.set(k, {
      title: t.title,
      sub: ft.mine
        ? (taskWorkspace(t)?.label ?? 'No project')
        : `Assigned to ${t.assigned_user_id ?? 'nobody yet'}`,
    });
    const run = plans.run;
    const who = ft.mine ? runSummary(run ?? { kind: 'self' }, executors) : undefined;
    lines.set(w, who ?? { title: 'Their choice', sub: 'Not shown to you' });
    // The task carries the state; its chain is ready once what it waits for is done, and its doer follows it.
    runs.set(k, state);
    runs.set(w, state.state === 'running' || state.state === 'ok' ? state : { state: 'idle' });
    if (!ft.mine) foreign.add(t.id);
    link(c, k);
    link(k, w);
  }
  for (const t of tasks) {
    const d = t.metadata.depends_on;
    for (const from of Array.isArray(d) ? d : []) {
      if (typeof from === 'string' && ids.has(from)) {
        link(nodeId(from, 'doer'), nodeId(t.id, 'chain'));
      }
    }
  }
  return {
    graph: { ...emptyChain(title), id: `flow_${collectionId}`, nodes, edges },
    runs,
    lines,
    foreign,
  };
}

/** The tasks a task waits for, read back off the links into its memory-chain node. */
export function waitsFor(graph: ChainGraph, taskId: string): string[] {
  const into = nodeId(taskId, 'chain');
  return graph.edges
    .filter((e) => e.to === into)
    .map((e) => splitNodeId(e.from))
    .filter((p): p is { taskId: string; part: Part } => p?.part === 'doer')
    .map((p) => p.taskId);
}

/**
 * Which link may be drawn in a workflow chart: only from a task's "does the work" to a later
 * task's "memory chain" (that is "waits for"). The scheduler lets a task wait only for tasks added
 * before it, which is also what rules out loops, so the chart says the same.
 */
export function workflowRule(order: readonly string[]) {
  return (g: ChainGraph, from: string, to: string): Connect => {
    const a = splitNodeId(from);
    const b = splitNodeId(to);
    if (!a || !b) return { ok: false, reason: 'Unknown node.' };
    if (a.part === 'chain' && b.part === 'task') return { ok: false, reason: 'Already linked.' };
    if (a.part !== 'doer' || b.part !== 'chain') {
      return {
        ok: false,
        reason:
          'Link “Does the work” of one task to the “Memory chain” of the task that waits for it.',
      };
    }
    if (a.taskId === b.taskId) return { ok: false, reason: 'A task cannot wait for itself.' };
    if (order.indexOf(a.taskId) > order.indexOf(b.taskId)) {
      return { ok: false, reason: 'A task can only wait for tasks that were added before it.' };
    }
    if (g.edges.some((e) => e.from === from && e.to === to))
      return { ok: false, reason: 'Already linked.' };
    return { ok: true };
  };
}
/** The project a task is about, or the collection's when it has none of its own. */
export const projectOf = (task: Task, fallback?: TaskWorkspace | null): TaskWorkspace | undefined =>
  taskWorkspace(task) ?? fallback ?? undefined;

/**
 * What the chart draws: every task the server returned for the collection, plus every task of
 * yours that it did not (a standalone task has no collection to ask for). Yours win, because they
 * carry your attempts and whether memory was pulled.
 */
export function flowItems(
  all: readonly Task[] | undefined,
  mine: readonly { task: Task | null; pulled: boolean; last: LastAttempt | null }[],
): FlowTask[] {
  // A removed task is cancelled. It is gone from the chart, as it is from everyone's todos.
  const gone = (t: Task) => t.status === 'cancelled' || t.status === 'rejected';
  const own = new Map(
    mine.flatMap((m) => (m.task && !gone(m.task) ? [[m.task.id, m] as const] : [])),
  );
  const out: FlowTask[] = [];
  for (const task of (all ?? []).filter((t) => !gone(t))) {
    const m = own.get(task.id);
    out.push({
      task: m?.task ?? task,
      mine: m !== undefined,
      pulled: m?.pulled ?? false,
      last: m?.last ?? null,
    });
    own.delete(task.id);
  }
  for (const m of own.values()) {
    if (m.task) out.push({ task: m.task, mine: true, pulled: m.pulled, last: m.last });
  }
  return out;
}
