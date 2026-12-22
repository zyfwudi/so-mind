import { Bot, CheckSquare2, Download, FolderPlus, Square, SquareTerminal } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  type Dispatch,
  type Executor,
  type LocalChoice,
  type MemoryPack,
  type RunPlan,
  type Todo,
  type TodoParent,
  taskPlans,
  taskWorkspace,
} from '../../api/sched';
import { AttentionList } from '../../components/sched/AttentionList';
import { Workflow } from '../../components/todos/Workflow';
import { CollectionDetail, NewCollection } from '../../components/todos/CollectionDetail';
import { CollectionRow, StepDots, TodoRow } from '../../components/todos/TodoRow';
import { useFeedback } from '../../components/ui/feedback';
import { Badge, Button, EmptyState } from '../../components/ui/primitives';
import { errMsg } from '../../lib/format';
import { runWarning, shortPath } from '../../lib/sched/local';
import { attentionText, stageOf } from '../../lib/sched/stage';
import { useChainData } from '../../lib/chain/useChainData';
import { SchedPage, StatusBadge, sched, useLoad, when } from './common';

function PackView({ pack }: { pack: MemoryPack }) {
  return (
    <div className="sched-pack">
      <p className="dim">
        {pack.items.length} memories, {pack.token_used} of {pack.token_budget} tokens
        {pack.dropped ? `, ${pack.dropped} left out for budget` : ''}
      </p>
      {pack.items.length === 0 ? (
        <p className="dim-faint">
          Nothing readable yet. Memories owned by others appear once their owners grant access.
        </p>
      ) : (
        <ul className="sched-pack-list">
          {pack.items.map((i) => (
            <li key={i.id}>
              <strong>{i.title || i.id}</strong>
              <span className="dim">{i.reason}</span>
              <p>{i.snippet}</p>
            </li>
          ))}
        </ul>
      )}
      <Button
        size="sm"
        onClick={() => void navigator.clipboard.writeText(JSON.stringify(pack, null, 2))}
      >
        Copy as JSON
      </Button>
    </div>
  );
}

const OUTCOME: Record<string, string> = {
  handed_off: 'opened in a terminal window, finish it there',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'stopped by you',
};

function attemptLabel(d: Dispatch): string {
  if (d.status === 'running') return 'running';
  if (d.status === 'lost') return 'lost, check the program before retrying';
  return OUTCOME[d.outcome ?? ''] ?? 'ended';
}

function Attempts({ attempts }: { attempts: Dispatch[] }) {
  if (attempts.length === 0) return null;
  return (
    <ul className="sched-attempts" aria-label="Attempts">
      {attempts.map((d) => (
        <li key={d.id}>
          <Badge tone={d.outcome === 'failed' || d.status === 'lost' ? 'danger' : 'neutral'}>
            #{d.attempt}
          </Badge>
          <span>{attemptLabel(d)}</span>
          {d.target ? <span className="dim">{d.target}</span> : null}
          <span className="dim-faint">{when(d.created_at)}</span>
          {d.error ? <span className="dim err">{d.error}</span> : null}
          {d.summary ? <span className="dim err">{d.summary}</span> : null}
        </li>
      ))}
    </ul>
  );
}

const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' } as const;

/**
 * Start the task the way its chain says: the assignee does it, a coding agent on this machine, or
 * a digital employee. Choosing who is done under Setup; this only runs it, and still asks first.
 */
function RunTask(props: {
  taskId: string;
  plan: RunPlan;
  status: Todo['assignment']['status'];
  broken: boolean;
  busy: boolean;
  onChanged: () => void;
}) {
  const { toast, confirm } = useFeedback();
  const executors = useLoad(() => sched.executors());
  const [attempts, setAttempts] = useState<Dispatch[]>([]);
  const [working, setWorking] = useState(false);
  const running = attempts.find((d) => d.status === 'running');
  const { plan } = props;

  async function refresh() {
    try {
      setAttempts((await sched.dispatches(props.taskId)).items);
    } catch {
      /* the todo list itself already reports a down scheduler */
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh closes over the same task id and status
  useEffect(() => {
    void refresh();
    // A running attempt ends on its own, so look again until it does.
    if (props.status === 'assigned' && !running) return;
    const timer = setInterval(() => void refresh(), 4000);
    return () => clearInterval(timer);
  }, [props.taskId, props.status, running?.id]);

  async function act(fn: () => Promise<unknown>, done: string) {
    setWorking(true);
    try {
      await fn();
      toast('success', done);
      await refresh();
      props.onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setWorking(false);
    }
  }

  async function runExecutor(id: string) {
    const target = executors.data?.items.find((e) => e.id === id);
    if (!target)
      return toast(
        'error',
        'That digital employee is no longer registered. Choose another under Setup.',
      );
    const ok = await confirm({
      title: `Run this task on ${target.name}?`,
      body:
        target.kind === 'agent'
          ? `It works as you in that folder and may ${target.target.endsWith('(edit)') ? 'change files there' : 'only read'}. It is given the task and the memory you can read for it.`
          : 'It receives the task text and a one-time token to read the memory you can read. It acts as you.',
      confirmLabel: 'Run',
    });
    if (ok) await act(() => sched.dispatch(props.taskId, target.id), `Started on ${target.name}`);
  }

  async function runAgent(pick: LocalChoice, label: string) {
    const info = await sched.local().catch(() => undefined);
    const agent = info?.agents.find((a) => a.id === pick.agent);
    const ok = await confirm({
      title: `Run this task on ${label}?`,
      body: runWarning(agent, pick.mode, pick.cwd, pick.interactive === true),
      confirmLabel: pick.interactive ? 'Open window' : 'Run',
    });
    if (ok) {
      await act(
        () => sched.dispatchLocal(props.taskId, pick),
        pick.interactive ? `Opened ${label}` : `Started on ${label}`,
      );
    }
  }

  if (running) {
    return (
      <div className="sched-actions">
        <Button
          size="sm"
          variant="danger"
          icon={Square}
          disabled={working}
          onClick={() => void act(() => sched.stopDispatch(running.id), 'Stopped')}
        >
          Stop attempt #{running.attempt}
        </Button>
        <Attempts attempts={attempts} />
      </div>
    );
  }

  const ready = props.status === 'assigned' && !props.broken;
  const off = props.busy || working;
  return (
    <div className="sched-actions">
      {props.status === 'assigned' && props.broken ? (
        <p className="dim" role="status">
          Three attempts failed, so it will not be started again automatically. Do it yourself or
          reassign it.
        </p>
      ) : null}
      {ready && plan.kind === 'self' ? (
        <p className="dim">
          You do this one. Choose a coding agent or a digital employee under Setup to hand it over.
        </p>
      ) : null}
      {ready && plan.kind === 'agent' ? (
        <div className="row">
          <Button
            size="sm"
            variant="primary"
            icon={plan.interactive ? SquareTerminal : Bot}
            disabled={off}
            onClick={() =>
              void runAgent(
                {
                  agent: plan.agent,
                  cwd: plan.cwd,
                  mode: plan.mode,
                  ...(plan.interactive ? { interactive: true } : {}),
                },
                `${AGENT_NAME[plan.agent]} in ${shortPath(plan.cwd)}`,
              )
            }
          >
            {plan.interactive ? 'Open' : 'Run on'} {AGENT_NAME[plan.agent]}
          </Button>
          <span className="dim">{shortPath(plan.cwd)}</span>
        </div>
      ) : null}
      {ready && plan.kind === 'executor' ? (
        <div className="row">
          <Button
            size="sm"
            variant="primary"
            icon={Bot}
            disabled={off}
            onClick={() => void runExecutor(plan.executor_id)}
          >
            Run on{' '}
            {executors.data?.items.find((e) => e.id === plan.executor_id)?.name ??
              'digital employee'}
          </Button>
        </div>
      ) : null}
      <Attempts attempts={attempts} />
    </div>
  );
}

/** One task in full: where it stands, the project, the memory chain, who does it, and what happened. */
function TaskDetail(props: {
  todo: Todo;
  /** Your other todos in the same collection, for the workflow chart. */
  siblings: readonly Todo[];
  version: unknown;
  projects: readonly { key: string; label: string }[];
  executors: readonly Executor[];
  onSelect: (id: string) => void;
  onChanged: () => void;
}) {
  const { todo } = props;
  const { toast, confirm } = useFeedback();
  const [pack, setPack] = useState<MemoryPack>();
  const [busy, setBusy] = useState(false);
  const task = todo.task;
  if (!task) return null;
  const taskId = task.id;
  const stage = stageOf(todo);

  async function run(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await fn();
      toast('success', done);
      props.onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function pull() {
    setBusy(true);
    try {
      setPack(await sched.pull(taskId));
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function complete() {
    const ok = await confirm({
      title: 'Mark as done?',
      body: 'The task leaves your todos.',
      confirmLabel: 'Done',
    });
    if (ok) await run(() => sched.complete(taskId, ''), 'Completed');
  }

  return (
    <article className="detail todo-detail">
      <header className="detail-head">
        <div className="row">
          <h2>{task.title}</h2>
          <StatusBadge status={task.status} />
          <span className="chain-spacer" />
          <StepDots stage={stage} />
        </div>
        <p className={stage.attention ? 'todo-flag-line' : 'dim'}>
          {stage.attention ? attentionText(stage.attention) : stage.label}
          {todo.parent ? ` · in ${todo.parent.title}` : ''}
        </p>
      </header>

      <p className="dim sched-desc">{task.description}</p>
      <div className="row sched-actions">
        {task.status === 'assigned' ? (
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => void run(() => sched.claim(taskId), 'Claimed')}
          >
            Claim
          </Button>
        ) : (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void complete()}>
            Done
          </Button>
        )}
        <Button size="sm" icon={Download} disabled={busy} onClick={() => void pull()}>
          Pull memory
        </Button>
        {todo.assignment.pulled_at ? <Badge>pulled</Badge> : null}
      </div>
      {task.blocked_by.length > 0 ? (
        <p
          className={
            task.blocked_by.some((b) => b.dead) ? 'sched-warn sched-blocked' : 'dim sched-blocked'
          }
          role="status"
        >
          {task.blocked_by.some((b) => b.dead)
            ? `A task it depends on will not finish: ${task.blocked_by
                .filter((b) => b.dead)
                .map((b) => b.title)
                .join(', ')}. Reassign it or do it yourself.`
            : `Waiting for: ${task.blocked_by.map((b) => b.title).join(', ')}. It can be started once they are done.`}
        </p>
      ) : null}

      <section className="todo-section">
        <h3>Setup</h3>
        {todo.parent ? (
          <Workflow
            parent={todo.parent}
            mine={props.siblings}
            canAdd={todo.parent.open}
            selected={task.id}
            executors={props.executors}
            projects={props.projects}
            version={props.version}
            onSelect={props.onSelect}
            onChanged={props.onChanged}
          />
        ) : (
          <Workflow
            standalone
            parent={{
              id: task.id,
              title: task.title,
              open: false,
              workspace: null,
              total: 1,
              done: 0,
            }}
            mine={[todo]}
            selected={task.id}
            executors={props.executors}
            projects={props.projects}
            version={props.version}
            onSelect={props.onSelect}
            onChanged={props.onChanged}
          />
        )}
      </section>

      {task.status === 'assigned' || task.status === 'running' ? (
        <RunTask
          taskId={taskId}
          plan={taskPlans(task).run ?? { kind: 'self' }}
          status={todo.assignment.status}
          broken={task.metadata.circuit_broken === true}
          busy={busy}
          onChanged={props.onChanged}
        />
      ) : null}
      {pack ? <PackView pack={pack} /> : null}
    </article>
  );
}

/** Collections first, each with its tasks under it; tasks that belong to none follow. */
function groupTodos(items: readonly Todo[]) {
  const groups = new Map<string, { parent: TodoParent; rows: Todo[] }>();
  const loose: Todo[] = [];
  for (const t of items) {
    if (!t.task) continue;
    if (t.parent) {
      const g = groups.get(t.parent.id) ?? { parent: t.parent, rows: [] };
      g.rows.push(t);
      groups.set(t.parent.id, g);
    } else loose.push(t);
  }
  return { groups: [...groups.values()], loose };
}

export function Todos() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { toast } = useFeedback();
  const load = useLoad(async () => {
    const [todos, attention, advice, executors, options] = await Promise.all([
      sched.todos(),
      sched.attention(),
      sched.advice(),
      sched.executors(),
      sched.analysisOptions(),
    ]);
    return {
      user: todos.user,
      items: todos.items,
      signals: attention.items,
      advice: advice.items,
      executors: executors.items,
      canOrchestrate: options.orchestrate,
    };
  });
  const onError = useCallback((m: string) => toast('error', m), [toast]);
  const { workspaces } = useChainData(onError);
  const projects = useMemo(
    () => workspaces.filter((w) => w.key).map((w) => ({ key: w.key, label: w.label })),
    [workspaces],
  );
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [making, setMaking] = useState(false);

  const items = load.data?.items ?? [];
  const executors = load.data?.executors ?? [];
  const executorName = (eid: string) => executors.find((e) => e.id === eid)?.name;
  const { groups, loose } = useMemo(() => groupTodos(items), [items]);
  const openTodo = items.find((t) => t.task?.id === id);
  const openGroup = groups.find((g) => g.parent.id === id);
  const go = (to?: string) => navigate(to ? `/todos/${to}` : '/todos');
  // Nothing chosen (or a link to something gone): show the first collection, else the first task, so the
  // right side is never an empty page.
  const first = groups[0]?.parent.id ?? loose[0]?.task?.id;
  useEffect(() => {
    if (!openTodo && !openGroup && first && load.data)
      navigate(`/todos/${first}`, { replace: true });
  }, [openTodo, openGroup, first, load.data, navigate]);
  const fold = (gid: string) =>
    setFolded((f) => {
      const n = new Set(f);
      if (!n.delete(gid)) n.add(gid);
      return n;
    });

  return (
    <SchedPage
      title="My todos"
      subtitle="Tasks assigned to you, grouped by collection. Open one to set its project, memory chain and who does it."
      actions={
        <Button size="sm" icon={FolderPlus} onClick={() => setMaking(true)}>
          New collection
        </Button>
      }
      load={load}
    >
      {load.data ? (
        <AttentionList
          signals={load.data.signals}
          advice={load.data.advice}
          executors={load.data.executors}
          canOrchestrate={load.data.canOrchestrate}
          onChanged={load.reload}
        />
      ) : null}
      {making ? (
        <NewCollection
          projects={projects}
          onCancel={() => setMaking(false)}
          onCreated={(gid) => {
            setMaking(false);
            load.reload();
            go(gid);
          }}
        />
      ) : null}
      {items.length === 0 && !making ? (
        <EmptyState
          icon={CheckSquare2}
          title="No todos"
          hint="Start a collection to keep adding tasks to, or wait for a task to be assigned to you."
        />
      ) : (
        <div className="todo-split">
          <section className="todo-list-pane" aria-label="Todos">
            {groups.map((g) => {
              const isOpen = !folded.has(g.parent.id);
              return (
                <div key={g.parent.id} className="todo-set">
                  <CollectionRow
                    parent={g.parent}
                    count={g.rows.length}
                    open={isOpen}
                    selected={g.parent.id === id}
                    needs={g.rows.filter((r) => stageOf(r).attention).length}
                    onToggle={() => fold(g.parent.id)}
                    onOpen={() => go(g.parent.id)}
                  />
                  {isOpen ? (
                    <ul className="todo-list">
                      {g.rows.map((r) => (
                        <TodoRow
                          key={r.assignment.id}
                          todo={r}
                          selected={r.task?.id === id}
                          showProject={
                            !!r.task && taskWorkspace(r.task)?.key !== g.parent.workspace?.key
                          }
                          executorName={executorName}
                          onOpen={() => go(r.task?.id)}
                        />
                      ))}
                    </ul>
                  ) : null}
                </div>
              );
            })}
            {loose.length > 0 ? (
              <div className="todo-set">
                {groups.length > 0 ? <h3 className="todo-set-title">Standalone</h3> : null}
                <ul className="todo-list">
                  {loose.map((r) => (
                    <TodoRow
                      key={r.assignment.id}
                      todo={r}
                      selected={r.task?.id === id}
                      showProject
                      executorName={executorName}
                      onOpen={() => go(r.task?.id)}
                    />
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
          <section className="todo-detail-pane" aria-label="Details">
            {openTodo ? (
              <TaskDetail
                key={openTodo.assignment.id}
                todo={openTodo}
                siblings={
                  openTodo.parent
                    ? (groups.find((g) => g.parent.id === openTodo.parent?.id)?.rows ?? [])
                    : []
                }
                version={load.data}
                projects={projects}
                executors={executors}
                onSelect={(tid) => go(tid)}
                onChanged={load.reload}
              />
            ) : openGroup && load.data ? (
              <CollectionDetail
                key={openGroup.parent.id}
                parent={openGroup.parent}
                rows={openGroup.rows}
                user={load.data.user}
                projects={projects}
                executors={executors}
                executorName={executorName}
                version={load.data}
                onOpenTask={(tid) => go(tid)}
                onChanged={load.reload}
              />
            ) : (
              <div className="todo-empty">
                <CheckSquare2 size={28} strokeWidth={1.4} aria-hidden />
                <h2>Pick a task or a collection</h2>
                <p>Its workflow, project and memory chain show here.</p>
              </div>
            )}
          </section>
        </div>
      )}
    </SchedPage>
  );
}
