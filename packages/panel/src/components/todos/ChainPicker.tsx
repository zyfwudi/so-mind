import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  type MemoryPlan,
  type Task,
  type TaskWorkspace,
  sched,
  taskPlans,
  taskWorkspace,
} from '../../api/sched';
import { TASK_BUDGET, TASK_K, chainToMemoryPlan, suggestChain } from '../../lib/chain/task';
import { listChains } from '../../lib/chain/store';
import { errMsg } from '../../lib/format';
import { useFeedback } from '../ui/feedback';
import { SelectField } from '../ui/select';

const DEFAULT = '__default__';
const AUTO = '__auto__';

/** What the card says the task reads through, in a few words. */
export function chainLabel(task: Pick<Task, 'metadata'>): string {
  const m = taskPlans(task).memory;
  if (!m) return 'Default';
  return m.chain?.name || 'Saved chain';
}

const SOURCE_NAME: Record<string, string> = {
  lessons: 'Lessons',
  persona: 'Persona',
  project: 'Project description',
  'project-docs': 'Project files',
};

/** One source of a chain as a short line, for the read-only list. */
function sourceLine(s: MemoryPlan['sources'][number]): string {
  if (s.type === 'workspace') {
    const layers = s.layers && s.layers.length < 3 ? ` ${s.layers.join('/')}` : '';
    return `${s.workspace ? (s.workspace.split('/').pop() ?? s.workspace) : 'No project'} memory${layers}`;
  }
  if (s.type === 'document') return s.name ?? s.docId;
  const base = SOURCE_NAME[s.type] ?? s.type;
  return 'workspace' in s && s.workspace ? `${base} · ${s.workspace.split('/').pop()}` : base;
}

/**
 * Choose the memory chain a task reads through, from the ones that already exist: your saved
 * chains, the default (everything you may read), or Auto, which picks by the task's project.
 * Chains are built on the Chains page, never here. Choosing copies the chain into the task, so
 * changing the chain later does not move tasks that already took it.
 */
export function ChainPicker(props: { task: Task; disabled: boolean; onChanged: () => void }) {
  const { task } = props;
  const { toast } = useFeedback();
  const chains = useMemo(() => listChains(), []);
  const current = taskPlans(task).memory;
  const ws = taskWorkspace(task);
  const [busy, setBusy] = useState(false);
  const suggested = useMemo(() => suggestChain(ws?.key, chains), [ws?.key, chains]);
  const value = current?.chain?.id ?? DEFAULT;
  const gone = current?.chain ? !chains.some((c) => c.id === current.chain?.id) : false;

  async function save(memory: MemoryPlan | null, done: string) {
    setBusy(true);
    try {
      await sched.setPlan(task.id, { memory });
      toast('success', done);
      props.onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  function choose(id: string) {
    if (id === DEFAULT) return void save(null, 'Reads everything you may read');
    if (id === AUTO) {
      if (!suggested) {
        return toast(
          'info',
          'No saved chain is about this project. Pick one, or keep the default.',
        );
      }
      return void save(chainToMemoryPlan(suggested), `Using “${suggested.name}”`);
    }
    const chain = chains.find((c) => c.id === id);
    if (chain) void save(chainToMemoryPlan(chain), `Using “${chain.name}”`);
  }

  return (
    <div className="todo-chain">
      <div className="chain-field">
        <span>Memory chain</span>
        <SelectField
          label="Memory chain"
          value={value}
          disabled={props.disabled || busy}
          options={[
            { value: DEFAULT, label: 'Default: everything I may read' },
            {
              value: AUTO,
              label: `Auto${
                suggested
                  ? `: ${suggested.name}`
                  : ws
                    ? ' (no chain fits this project)'
                    : ' (needs a project)'
              }`,
            },
            ...(current?.chain && gone
              ? [{ value: current.chain.id, label: `${current.chain.name} (no longer saved)` }]
              : []),
          ]}
          groups={
            chains.length > 0
              ? [
                  {
                    label: 'My chains',
                    options: chains.map((c) => ({ value: c.id, label: c.name })),
                  },
                ]
              : []
          }
          onChange={choose}
        />
      </div>
      {chains.length === 0 ? (
        <p className="dim">
          You have no saved chains yet. <Link to="/chains">Build one on the Chains page</Link>, then
          choose it here.
        </p>
      ) : null}
      {current ? (
        <>
          <ul className="todo-chain-reads" aria-label="What it reads">
            {current.sources.map((s, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed, read-only list
              <li key={i}>{sourceLine(s)}</li>
            ))}
          </ul>
          <p className="dim">
            Best {current.k}, within {current.budget} tokens.
            {current.chain
              ? ' A copy as it was when chosen: choose it again to pick up changes.'
              : ''}
          </p>
        </>
      ) : (
        <p className="dim">
          Reads up to {TASK_K} memories within {TASK_BUDGET} tokens, from everything you may read.
        </p>
      )}
    </div>
  );
}

/** The project a task is about: pick from the projects that have memory, or none. */
export function WorkspaceField(props: {
  task: Task;
  /** What the task is treated as being about when it has no project of its own. */
  fallback?: TaskWorkspace | undefined;
  options: readonly { key: string; label: string }[];
  disabled: boolean;
  onChanged: () => void;
}) {
  const { toast } = useFeedback();
  const ws = taskWorkspace(props.task);
  const [busy, setBusy] = useState(false);

  async function set(key: string) {
    setBusy(true);
    try {
      const next: TaskWorkspace | null = key
        ? { key, label: props.options.find((o) => o.key === key)?.label ?? key }
        : null;
      await sched.setPlan(props.task.id, { workspace: next });
      props.onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  const missing = ws && !props.options.some((o) => o.key === ws.key);
  return (
    <div className="chain-field">
      <span>Project</span>
      <SelectField
        label="Project"
        value={ws?.key ?? ''}
        disabled={props.disabled || busy}
        options={[
          {
            value: '',
            label: props.fallback
              ? `Same as the collection (${props.fallback.label})`
              : 'No project',
          },
          ...(missing && ws ? [{ value: ws.key, label: ws.label }] : []),
          ...props.options.map((o) => ({ value: o.key, label: o.label })),
        ]}
        onChange={(v) => void set(v)}
      />
    </div>
  );
}
