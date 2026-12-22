import { Lock, LockOpen } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Executor, type Todo, type TodoParent, sched } from '../../api/sched';
import { listChains } from '../../lib/chain/store';
import { chainToMemoryPlan } from '../../lib/chain/task';
import { errMsg } from '../../lib/format';
import { share, stageOf } from '../../lib/sched/stage';
import { TextInput } from '../ui/fields';
import { useFeedback } from '../ui/feedback';
import { Badge, Button } from '../ui/primitives';
import { SelectField } from '../ui/select';
import { TodoRow } from './TodoRow';
import { Workflow } from './Workflow';

type Option = { key: string; label: string };

/** A collection: how far it is, what is in it, and a place to keep adding. */
export function CollectionDetail(props: {
  parent: TodoParent;
  rows: Todo[];
  user: string;
  projects: readonly Option[];
  executors: readonly Executor[];
  executorName: (id: string) => string | undefined;
  version: unknown;
  onOpenTask: (id: string) => void;
  onChanged: () => void;
}) {
  const { parent, rows } = props;
  const { toast, confirm } = useFeedback();
  const chains = useMemo(() => listChains(), []);
  const [chainId, setChainId] = useState('');
  const [busy, setBusy] = useState(false);

  async function act(fn: () => Promise<unknown>, done: string) {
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

  async function applyChain() {
    const chain = chains.find((c) => c.id === chainId);
    if (!chain) return;
    const live = rows.filter(
      (r) => r.task && !['done', 'rejected', 'cancelled'].includes(r.task.status),
    );
    const ok = await confirm({
      title: `Use “${chain.name}” for ${live.length} task${live.length === 1 ? '' : 's'}?`,
      body: 'Each task gets its own copy of the chain and reads through it from now on. Tasks that already have a chain are changed too.',
      confirmLabel: 'Apply',
    });
    if (!ok) return;
    const plan = chainToMemoryPlan(chain);
    await act(async () => {
      for (const r of live) if (r.task) await sched.setPlan(r.task.id, { memory: plan });
    }, `Applied to ${live.length}`);
  }

  async function toggle() {
    const closing = parent.open;
    if (closing) {
      const ok = await confirm({
        title: 'Close this collection?',
        body: 'It stops taking new tasks and finishes once everything in it is done.',
        confirmLabel: 'Close',
      });
      if (!ok) return;
    }
    await act(
      () => sched.setCollectionOpen(parent.id, !closing),
      closing ? 'Closed' : 'Open again',
    );
  }

  const siblings = rows.filter((r) => r.task);
  const needs = siblings.filter((r) => stageOf(r).attention).length;

  return (
    <article className="detail todo-detail">
      <header className="detail-head">
        <div className="row">
          <h2>{parent.title}</h2>
          {parent.open ? <Badge tone="accent">open</Badge> : <Badge>closed</Badge>}
          <span className="chain-spacer" />
          <Button
            size="sm"
            icon={parent.open ? Lock : LockOpen}
            disabled={busy}
            onClick={() => void toggle()}
          >
            {parent.open ? 'Close collection' : 'Open again'}
          </Button>
        </div>
        <div className="todo-group-meta">
          <span className="todo-bar wide" aria-hidden>
            <span style={{ width: `${Math.round(share(parent.done, parent.total) * 100)}%` }} />
          </span>
          <span className="dim">
            {parent.done} of {parent.total} done{needs > 0 ? `, ${needs} need you` : ''}
          </span>
          {parent.workspace ? <Badge>{parent.workspace.label}</Badge> : null}
        </div>
      </header>

      <section className="todo-section">
        <h3>Workflow</h3>
        <p className="dim">
          Each task is three nodes: the memory chain it reads, the task, and who does it. Click a
          node to change it. Drag from one task’s “Does the work” onto another’s “Memory chain” to
          make that one wait.
        </p>
        <Workflow
          canAdd={parent.open}
          parent={parent}
          mine={rows}
          selected={undefined}
          executors={props.executors}
          projects={props.projects}
          version={props.version}
          onSelect={props.onOpenTask}
          onChanged={props.onChanged}
        />
      </section>

      <section className="todo-section">
        <h3>Memory chain for all</h3>
        {chains.length === 0 ? (
          <p className="dim">
            You have no saved chains yet. Build one on the Chains page, then apply it here.
          </p>
        ) : (
          <div className="row">
            <SelectField
              label="Chain to apply"
              value={chainId}
              placeholder="Choose a chain…"
              disabled={busy}
              width={260}
              options={chains.map((c) => ({ value: c.id, label: c.name }))}
              onChange={setChainId}
            />
            <Button size="sm" disabled={busy || !chainId} onClick={() => void applyChain()}>
              Apply to every open task
            </Button>
          </div>
        )}
      </section>

      <section className="todo-section">
        <h3>In your todos ({siblings.length})</h3>
        <ul className="todo-list">
          {siblings.map((r) => (
            <TodoRow
              key={r.assignment.id}
              todo={r}
              selected={false}
              showProject={false}
              executorName={props.executorName}
              onOpen={() => props.onOpenTask(r.task?.id ?? '')}
            />
          ))}
        </ul>
      </section>
    </article>
  );
}

/** A small form to start a collection. */
export function NewCollection(props: {
  projects: readonly Option[];
  onCreated: (id: string) => void;
  onCancel: () => void;
}) {
  const { toast } = useFeedback();
  const [title, setTitle] = useState('');
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);

  async function create() {
    setBusy(true);
    try {
      const key = project;
      const made = await sched.createCollection(
        title.trim(),
        key ? { key, label: props.projects.find((p) => p.key === key)?.label ?? key } : undefined,
      );
      props.onCreated(made.id);
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="todo-new stack">
      <TextInput
        aria-label="Collection title"
        placeholder="Name this collection"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <SelectField
        label="Project"
        value={project}
        options={[
          { value: '', label: 'No project' },
          ...props.projects.map((p) => ({ value: p.key, label: p.label })),
        ]}
        onChange={setProject}
      />
      <div className="row">
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !title.trim()}
          onClick={() => void create()}
        >
          Create
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
