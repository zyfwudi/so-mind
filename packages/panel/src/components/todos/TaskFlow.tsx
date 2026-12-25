import { Plus, Trash2, Unlink } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Executor, type RunPlan, type TaskWorkspace, sched, taskPlans } from '../../api/sched';
import { NODE_H, type ChainNode } from '../../lib/chain/graph';
import { errMsg } from '../../lib/format';
import {
  type FlowTask,
  type Part,
  nodeId,
  runReady,
  runSummary,
  splitNodeId,
  waitsFor,
  workflowGraph,
  workflowRule,
} from '../../lib/sched/flow';
import { ChainCanvas } from '../chain/ChainCanvas';
import { ExecutorFields } from '../sched/ExecutorFields';
import { useFeedback } from '../ui/feedback';
import { TextInput } from '../ui/fields';
import { Button } from '../ui/primitives';
import { ChainPicker, WorkspaceField } from './ChainPicker';

const NO_ISSUES = new Map<string, string>();
const NOOP = () => {};

/**
 * The workflow of a collection as the flow chart. Each task is three nodes: the memory chain it
 * reads through, the task, and who does it. Click a node to change that part underneath it. Drag
 * from one task's "Does the work" to another's "Memory chain" to make the second wait for the first,
 * click a link to remove it, add a task above the chart, remove one with its own button.
 */
export function TaskFlow(props: {
  collectionId: string;
  title: string;
  /** The collection's own project, used for a task that has none. */
  workspace?: TaskWorkspace | null;
  items: readonly FlowTask[];
  executors: readonly Executor[];
  projects: readonly { key: string; label: string }[];
  /** The task whose parts are shown selected. */
  selected: string | undefined;
  /** Whether tasks can be added to this collection (it is open and yours). */
  canAdd: boolean;
  /** Open this task's page. */
  onOpen: (taskId: string) => void;
  onChanged: () => void;
}) {
  const { toast, confirm } = useFeedback();
  const [pick, setPick] = useState<string | undefined>();
  const [edge, setEdge] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState('');
  // The doer being chosen, kept apart from what is saved until it is complete.
  const [draft, setDraft] = useState<{ id: string; run: RunPlan } | undefined>();

  const flow = useMemo(
    () => workflowGraph(props.collectionId, props.title, props.items, props.executors),
    [props.collectionId, props.title, props.items, props.executors],
  );
  const order = useMemo(() => props.items.map((i) => i.task.id), [props.items]);
  const rule = useMemo(() => workflowRule(order), [order]);

  // Which node is selected: the one clicked, or else the chain node of the task the page is on.
  const node = pick ?? (props.selected ? nodeId(props.selected, 'chain') : undefined);
  const at = node ? splitNodeId(node) : undefined;
  const current = props.items.find((i) => i.task.id === at?.taskId);
  const task = current?.task;
  const mine = current?.mine === true;
  const open = !!task && ['assigned', 'claimed', 'running'].includes(task.status);
  const editable = open && mine;
  const run: RunPlan =
    draft && draft.id === task?.id
      ? draft.run
      : ((task ? taskPlans(task).run : undefined) ?? { kind: 'self' });
  const height = Math.max(0, ...flow.graph.nodes.map((n) => n.y)) + NODE_H + 40;
  const title_ = (id: string) => props.items.find((i) => i.task.id === id)?.task.title ?? id;

  async function act(fn: () => Promise<unknown>, done?: string) {
    setBusy(true);
    try {
      await fn();
      if (done) toast('success', done);
      props.onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  const setWaits = (taskId: string, ids: string[]) => act(() => sched.setDependsOn(taskId, ids));

  function onConnect(from: string, to: string) {
    const a = splitNodeId(from);
    const b = splitNodeId(to);
    if (!a || !b) return;
    const t = props.items.find((i) => i.task.id === b.taskId);
    if (!t?.mine)
      return toast('info', 'That task is not yours, so you cannot change what it waits for.');
    void setWaits(b.taskId, [...waitsFor(flow.graph, b.taskId), a.taskId]);
  }

  function removeEdge(id: string) {
    const e = flow.graph.edges.find((x) => x.id === id);
    const from = e && splitNodeId(e.from);
    const to = e && splitNodeId(e.to);
    // Only a "waits for" link can be removed; the link inside a task is what keeps its three nodes together.
    if (!from || !to || from.part !== 'doer' || to.part !== 'chain') return;
    setEdge(undefined);
    void setWaits(
      to.taskId,
      waitsFor(flow.graph, to.taskId).filter((t) => t !== from.taskId),
    );
  }

  async function removeTask() {
    if (!task) return;
    const ok = await confirm({
      title: `Remove “${task.title}”?`,
      body: 'It is cancelled and leaves everyone’s todos. Tasks that depend on it will wait until their dependency links are changed.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    setPick(undefined);
    await act(() => sched.cancel(task.id, 'removed from the workflow'), 'Removed');
  }

  async function addTask() {
    const t = title.trim();
    if (!t) return;
    const assignee = props.items.find((i) => i.mine)?.task.assigned_user_id;
    await act(async () => {
      await sched.addChild(props.collectionId, { title: t, ...(assignee ? { assignee } : {}) });
      setTitle('');
    }, 'Added');
  }

  async function saveRun() {
    if (!task) return;
    await act(async () => {
      await sched.setPlan(task.id, { run: run.kind === 'self' ? null : run });
      setDraft(undefined);
    }, 'Saved');
  }

  const describe = (n: ChainNode) => {
    const l = flow.lines.get(n.id);
    return { title: l?.title ?? n.id, sub: l?.sub ?? '' };
  };
  const names: Record<Part, string> = {
    chain: 'Memory chain',
    task: 'Task',
    doer: 'Does the work',
  };

  return (
    <div className="todo-flow">
      {props.canAdd ? (
        <div className="row todo-flow-add">
          <TextInput
            aria-label="New task"
            placeholder="Add a task to this collection"
            value={title}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void addTask()}
          />
          <Button
            size="sm"
            icon={Plus}
            disabled={busy || !title.trim()}
            onClick={() => void addTask()}
          >
            Add
          </Button>
        </div>
      ) : null}

      <div className="chain-page todo-flow-chart" style={{ height }}>
        <ChainCanvas
          graph={flow.graph}
          {...(node ? { selectedNode: node } : {})}
          {...(edge ? { selectedEdge: edge } : {})}
          runs={flow.runs}
          issues={NO_ISSUES}
          describe={describe}
          readOnly={busy}
          keepSub
          fixedNodes
          rule={rule}
          empty={<span className="dim">No tasks yet. Add one above.</span>}
          onSelectNode={(id) => {
            setEdge(undefined);
            setPick(id);
          }}
          onSelectEdge={setEdge}
          onMoveNode={NOOP}
          onConnect={onConnect}
          onReject={(m) => toast('info', m)}
          onDropNew={NOOP}
        />
      </div>

      {edge ? (
        <div className="todo-flow-panel">
          <p className="dim">
            This link means the task on the right waits for the one on the left.
          </p>
          <div className="row">
            <Button
              size="sm"
              variant="danger"
              icon={Unlink}
              disabled={busy}
              onClick={() => removeEdge(edge)}
            >
              Remove link
            </Button>
          </div>
        </div>
      ) : task && at ? (
        <div className="todo-flow-panel">
          <div className="row todo-flow-pick">
            <strong className="todo-flow-name">
              {names[at.part]} · {task.title}
            </strong>
            <span className="chain-spacer" />
            <Button
              size="sm"
              variant="ghost"
              disabled={props.selected === task.id}
              onClick={() => props.onOpen(task.id)}
            >
              Open task
            </Button>
          </div>
          {task.flow ? <p className="dim">Event flow: {task.flow.state.replaceAll('_', ' ')}{mine && task.flow.last_error ? ` · ${task.flow.last_error}` : ''}</p> : null}
          {!mine ? (
            <p className="dim">
              This task belongs to someone else. You can see where it is, not change it.
            </p>
          ) : null}

          {at.part === 'chain' ? (
            <>
              <ChainPicker task={task} disabled={!editable} onChanged={props.onChanged} />
              <p className="dim">
                {waitsFor(flow.graph, task.id).length > 0
                  ? `Waits for: ${waitsFor(flow.graph, task.id).map(title_).join(', ')}. Click a link to remove it.`
                  : 'Waits for nothing. Drag from another task’s “Does the work” onto this memory chain to make it wait.'}
              </p>
            </>
          ) : null}

          {at.part === 'task' ? (
            <div className="stack">
              <WorkspaceField
                task={task}
                fallback={props.workspace ?? undefined}
                options={props.projects}
                disabled={!editable}
                onChanged={props.onChanged}
              />
              <div className="row">
                <Button
                  size="sm"
                  variant="danger"
                  icon={Trash2}
                  disabled={busy || !editable}
                  onClick={() => void removeTask()}
                >
                  Remove task
                </Button>
              </div>
            </div>
          ) : null}

          {at.part === 'doer' ? (
            <div className="stack">
              {(() => {
                const s = runSummary(run, props.executors);
                return <p className="dim">{`${s.title} · ${s.sub}`}</p>;
              })()}
              <ExecutorFields
                run={run}
                executors={props.executors}
                readOnly={!editable || busy}
                onChange={(r) => setDraft({ id: task.id, run: r })}
              />
              {draft && draft.id === task.id ? (
                <div className="row">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || !runReady(draft.run)}
                    onClick={() => void saveRun()}
                  >
                    {busy ? 'Saving…' : 'Use this'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setDraft(undefined)}
                  >
                    Cancel
                  </Button>
                  {!runReady(draft.run) ? (
                    <span className="dim">
                      {draft.run.kind === 'agent'
                        ? 'Choose the agent and its folder first.'
                        : 'Choose one first.'}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="dim">Click a node to change it.</p>
      )}
    </div>
  );
}
