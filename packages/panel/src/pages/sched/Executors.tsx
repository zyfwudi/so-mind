import { Bot, Plus, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import type { Executor, LocalInfo } from '../../api/sched';
import { LocalMachine } from '../../components/sched/LocalMachine';
import { useFeedback } from '../../components/ui/feedback';
import { Badge, Button, Card, EmptyState, Segmented } from '../../components/ui/primitives';
import { errMsg } from '../../lib/format';
import { installedAgents, shortPath, workspacesFor } from '../../lib/sched/local';
import { type ExecutorDraft, draftToInput, emptyDraft } from '../../lib/sched/executor-form';
import { SchedPage, sched, useLoad } from './common';
import { TextArea, TextInput } from '../../components/ui/fields';
import { SelectField } from '../../components/ui/select';

const KIND_LABEL = { command: 'command', http: 'service', agent: 'agent' } as const;

function ExecutorRow({ executor, onChanged }: { executor: Executor; onChanged: () => void }) {
  const { toast, confirm } = useFeedback();
  const [busy, setBusy] = useState(false);

  async function remove() {
    const ok = await confirm({
      title: `Remove ${executor.name}?`,
      body: 'Attempts already running keep going. Past attempts stay in the task history.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await sched.removeExecutor(executor.id);
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="sched-row sched-row-2">
      <div className="sched-row-main">
        <strong>{executor.name}</strong>
        <span className="dim">{executor.target}</span>
      </div>
      <Badge>{KIND_LABEL[executor.kind]}</Badge>
      <Button
        size="sm"
        variant="danger"
        icon={Trash2}
        disabled={busy}
        onClick={() => void remove()}
      >
        Remove
      </Button>
    </li>
  );
}

function Field(props: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="sched-field">
      <label htmlFor={props.id}>{props.label}</label>
      {props.children}
      {props.hint ? <span className="dim-faint">{props.hint}</span> : null}
    </div>
  );
}

function AddExecutor({ onAdded }: { onAdded: () => void }) {
  const { toast } = useFeedback();
  const [draft, setDraft] = useState<ExecutorDraft>(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<LocalInfo>();
  // Detected once, so the folder list and the installed agents are offered instead of typed.
  useEffect(() => {
    void sched.local().then(setLocal, () => setLocal(undefined));
  }, []);
  const set = <K extends keyof ExecutorDraft>(k: K, v: ExecutorDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));
  const parsed = draftToInput(draft);

  async function add() {
    if (!parsed.ok) return;
    setBusy(true);
    try {
      await sched.addExecutor(parsed.input);
      setDraft(emptyDraft());
      toast('success', 'Registered');
      onAdded();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Register a digital employee">
      <form
        className="sched-form"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Segmented
          label="Kind"
          value={draft.kind}
          onChange={(v) => set('kind', v)}
          options={[
            { value: 'agent', label: 'Local agent' },
            { value: 'command', label: 'Command' },
            { value: 'http', label: 'Service on this machine' },
          ]}
        />
        <Field id="exec-name" label="Name">
          <TextInput
            id="exec-name"
            value={draft.name}
            onChange={(e) => set('name', e.target.value)}
            maxLength={64}
          />
        </Field>
        {draft.kind === 'agent' ? (
          <>
            <Segmented
              label="Agent"
              value={draft.agent}
              onChange={(v) => set('agent', v)}
              options={[
                {
                  value: 'claude',
                  label: 'Claude Code',
                  disabled: local ? !installedAgents(local).some((a) => a.id === 'claude') : false,
                },
                {
                  value: 'codex',
                  label: 'Codex',
                  disabled: local ? !installedAgents(local).some((a) => a.id === 'codex') : false,
                },
              ]}
            />
            {local && installedAgents(local).length === 0 ? (
              <p className="dim-faint">No Claude Code or Codex was found on this machine.</p>
            ) : null}
            <Field
              id="exec-agent-cwd"
              label="Folder it works in"
              hint="Pick one it already knows, or type a full path."
            >
              <SelectField
                id="exec-agent-cwd"
                label="Folder it works in"
                creatable
                value={draft.cwd}
                placeholder="/Users/you/project"
                options={(local ? workspacesFor(local, draft.agent) : []).map((w) => ({
                  value: w.path,
                  label: `${w.name} (${shortPath(w.path)})`,
                }))}
                onChange={(v) => set('cwd', v)}
              />
            </Field>
            <Segmented
              label="What it may do"
              value={draft.mode}
              onChange={(v) => set('mode', v)}
              options={[
                { value: 'read', label: 'Read only' },
                { value: 'edit', label: 'Edit files' },
              ]}
            />
            <p className={draft.mode === 'edit' ? 'sched-warn' : 'dim'}>
              {draft.mode === 'edit'
                ? 'It may change files in that folder, as you. Only one editing agent runs in a folder at a time. Anything outside the folder, or any other risky action, is refused, because nobody is there to approve it.'
                : 'It can read the folder and report back. It cannot change files or run risky commands.'}
            </p>
            <Field id="exec-agent-model" label="Model (optional)">
              <TextInput
                id="exec-agent-model"
                value={draft.model}
                onChange={(e) => set('model', e.target.value)}
              />
            </Field>
            <Field
              id="exec-agent-timeout"
              label="Time limit in seconds (optional)"
              hint="Default 1800."
            >
              <TextInput
                id="exec-agent-timeout"
                inputMode="numeric"
                value={draft.timeout}
                onChange={(e) => set('timeout', e.target.value)}
              />
            </Field>
            <Field
              id="exec-agent-env"
              label="Environment variables to pass on (optional)"
              hint="Names only, for example a proxy setting the agent needs. SO_SCHED_*, SO_MIND_* and legacy SO_MEMORY_* can never be passed."
            >
              <TextInput
                id="exec-agent-env"
                value={draft.env}
                onChange={(e) => set('env', e.target.value)}
              />
            </Field>
          </>
        ) : draft.kind === 'command' ? (
          <>
            <Field
              id="exec-argv"
              label="Program and arguments"
              hint="One per line. The first line is the program. Nothing here goes through a shell."
            >
              <TextArea
                id="exec-argv"
                rows={4}
                spellCheck={false}
                value={draft.argv}
                onChange={(e) => set('argv', e.target.value)}
              />
            </Field>
            <Field id="exec-cwd" label="Working directory (optional)">
              <TextInput
                id="exec-cwd"
                value={draft.cwd}
                onChange={(e) => set('cwd', e.target.value)}
              />
            </Field>
            <Field id="exec-timeout" label="Time limit in seconds (optional)" hint="Default 1800.">
              <TextInput
                id="exec-timeout"
                inputMode="numeric"
                value={draft.timeout}
                onChange={(e) => set('timeout', e.target.value)}
              />
            </Field>
            <Field
              id="exec-env"
              label="Environment variables to pass on (optional)"
              hint="Names only. It starts with a small base environment; SO_SCHED_*, SO_MIND_* and legacy SO_MEMORY_* can never be passed."
            >
              <TextInput
                id="exec-env"
                value={draft.env}
                onChange={(e) => set('env', e.target.value)}
              />
            </Field>
          </>
        ) : (
          <Field id="exec-url" label="Address" hint="Only 127.0.0.1, localhost or ::1 is accepted.">
            <TextInput
              id="exec-url"
              placeholder="http://127.0.0.1:9000/run"
              value={draft.url}
              onChange={(e) => set('url', e.target.value)}
            />
          </Field>
        )}
        <p className="dim">
          {draft.kind === 'agent'
            ? 'It is given the task and the memory you can read for it, as its prompt. It is never given any token.'
            : 'It receives the task on stdin or in the request, and a one-time token to pull the memory you can read. It never receives memory unasked.'}
        </p>
        {!parsed.ok && (draft.name || draft.argv || draft.url || draft.cwd) ? (
          <p className="dim-faint" role="status">
            {parsed.problem}
          </p>
        ) : null}
        <div className="row">
          <Button type="submit" variant="primary" icon={Plus} disabled={busy || !parsed.ok}>
            Register
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function Executors() {
  const load = useLoad(() => sched.executors());
  const items = load.data?.items ?? [];
  return (
    <SchedPage
      title="Digital employees"
      subtitle="Programs you register to carry out tasks assigned to you. Only you can use yours."
      load={load}
    >
      <LocalMachine />
      <Card title="Yours">
        {items.length === 0 ? (
          <EmptyState
            icon={Bot}
            title="None registered"
            hint="Register one below, then hand a task to it from My todos."
          />
        ) : (
          <ul className="sched-list">
            {items.map((e) => (
              <ExecutorRow key={e.id} executor={e} onChanged={load.reload} />
            ))}
          </ul>
        )}
      </Card>
      <AddExecutor onAdded={load.reload} />
    </SchedPage>
  );
}
