import { Check, Play, RefreshCw, SquareTerminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { LocalAgent, LocalChoice, LocalInfo } from '../../api/sched';
import { sched } from '../../api/sched';
import { Badge, Button, Segmented } from '../ui/primitives';
import { type SelectGroup, SelectField } from '../ui/select';
import { errMsg } from '../../lib/format';
import {
  PROBLEM_TEXT,
  choiceProblem,
  defaultAgent,
  installedAgents,
  openElsewhere,
  openFor,
  openSessionsFor,
  shortPath,
  workspacesFor,
} from '../../lib/sched/local';
import { TextInput } from '../ui/fields';

const OTHER = '__other__';

const agents = (info: LocalInfo, id: LocalAgent) =>
  info.agents.find((a) => a.id === id)?.label ?? id;

/**
 * Pick which coding agent found on this machine runs the task, and in which folder.
 * Everything is detected, nothing is typed unless the folder is not in the list.
 */
export function LocalAgentPicker(props: {
  disabled?: boolean;
  /** `choose` only picks the agent and folder (for a task's plan); nothing starts. */
  submit?: 'run' | 'choose';
  onRun: (choice: LocalChoice, label: string) => void;
}) {
  const [info, setInfo] = useState<LocalInfo>();
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [agent, setAgent] = useState<LocalAgent>();
  const [folder, setFolder] = useState('');
  const [typed, setTyped] = useState('');
  const [mode, setMode] = useState<'read' | 'edit'>('read');
  const [how, setHow] = useState<'window' | 'background'>('window');

  async function detect(refresh: boolean) {
    setChecking(true);
    try {
      const next = await sched.local(refresh);
      setInfo(next);
      setError(undefined);
      // Keep a choice that is still valid; otherwise fall back to what is installed now.
      setAgent((cur) =>
        cur && next.agents.some((a) => a.id === cur && a.installed) ? cur : defaultAgent(next),
      );
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setChecking(false);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: detect once when the card opens
  useEffect(() => {
    void detect(false);
  }, []);

  if (error) {
    return (
      <p className="dim" role="alert">
        Could not look for agents on this machine. {error}
      </p>
    );
  }
  if (!info) return <p className="dim">Looking for agents on this machine…</p>;

  const installed = installedAgents(info);
  const detected = (
    <div className="sched-detected">
      {info.agents.map((a) => (
        <Badge key={a.id} tone={a.installed ? 'accent' : 'neutral'}>
          {a.label}
          {a.installed ? (a.version ? ` ${a.version}` : '') : ' not found'}
        </Badge>
      ))}
      <Button
        size="sm"
        variant="ghost"
        icon={RefreshCw}
        disabled={checking}
        onClick={() => void detect(true)}
      >
        {checking ? 'Checking…' : 'Detect again'}
      </Button>
    </div>
  );

  if (installed.length === 0) {
    return (
      <div className="stack">
        {detected}
        <p className="dim">
          No coding agent was found. Install Claude Code or Codex, then choose Detect again. You can
          also <Link to="/executors">register your own program</Link>.
        </p>
      </div>
    );
  }

  const open = agent ? openSessionsFor(info, agent) : [];
  const openPaths = new Set(open.map((r) => r.path));
  // Folders already listed as open are not repeated in the lists below.
  const spaces = (agent ? workspacesFor(info, agent) : []).filter((w) => !openPaths.has(w.path));
  const windowOk = info.can_open_terminal;
  const interactive = how === 'window' && windowOk;
  const cwd = folder === OTHER ? typed.trim() : folder;
  const problem = choiceProblem({ agent, cwd });
  const chosen = installed.find((a) => a.id === agent);
  const label = `${chosen?.label ?? ''} in ${shortPath(cwd)}`;
  const beside = agent && cwd ? openElsewhere(info, agent, cwd) : [];
  const usedHere = spaces.filter((w) => agent && w.seen_by.includes(agent));
  const knownElsewhere = spaces.filter((w) => !(agent && w.seen_by.includes(agent)));
  const asOption = (w: (typeof spaces)[number]) => ({
    value: w.path,
    label: `${w.name} (${shortPath(w.path)})`,
  });
  // Empty groups are left out, as the old <optgroup>s were.
  const folderGroups: SelectGroup[] = [
    {
      label: 'Open right now',
      options: open.map((r) => ({
        value: r.path,
        label: `${r.name} (${shortPath(r.path)}), open ${openFor(r.started_ago_s)}`,
      })),
    },
    { label: `Used with ${chosen?.label ?? 'this agent'}`, options: usedHere.map(asOption) },
    { label: 'Other folders it knows', options: knownElsewhere.map(asOption) },
  ].filter((g) => g.options.length > 0);

  return (
    <div className="stack sched-picker">
      {detected}
      {!info.can_run ? (
        <p className="sched-warn" role="status">
          This scheduler does not start programs on the machine it runs on, so tasks cannot run
          here. Run the scheduler on your own computer to use a local agent.
        </p>
      ) : null}
      <Segmented
        label="Agent"
        value={agent ?? installed[0].id}
        onChange={(v) => {
          setAgent(v);
          setFolder('');
        }}
        options={installed.map((a) => ({ value: a.id, label: a.label }))}
      />
      <div className="sched-field">
        <label htmlFor="local-folder">Workspace</label>
        <SelectField
          id="local-folder"
          label="Workspace"
          value={folder}
          placeholder="Choose a folder"
          groups={folderGroups}
          options={[{ value: OTHER, label: 'Another folder…' }]}
          onChange={setFolder}
        />
      </div>
      {folder === OTHER ? (
        <div className="sched-field">
          <label htmlFor="local-folder-typed">Folder (full path)</label>
          <TextInput
            id="local-folder-typed"
            placeholder="/Users/you/project"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
      ) : null}
      <Segmented
        label="How to run"
        value={interactive ? 'window' : 'background'}
        onChange={setHow}
        options={[
          { value: 'window', label: 'New terminal window', disabled: !windowOk },
          { value: 'background', label: 'In the background' },
        ]}
      />
      <p className="dim">
        {interactive
          ? 'A new window opens with the task and your memory already typed in. You can watch it, answer it and finish the work there.'
          : 'It runs without a window and reports back here. Anything it is not allowed to do is refused, because nobody is there to approve it.'}
        {!windowOk ? ' Opening a window is only supported on macOS for now.' : ''}
      </p>
      <Segmented
        label="What it may do"
        value={mode}
        onChange={setMode}
        options={[
          { value: 'read', label: 'Read only' },
          { value: 'edit', label: 'Edit files' },
        ]}
      />
      {mode === 'edit' && !interactive ? (
        <p className="sched-warn">
          It may change files in that folder, as you. Only one editing agent runs in a folder at a
          time.
        </p>
      ) : null}
      {beside.length > 0 ? (
        <p className="sched-warn" role="status">
          {beside.map((b) => agents(info, b.agent)).join(', ')} is already open in this folder. A
          second agent would work beside it and may change the same files.
        </p>
      ) : null}
      {problem && (folder || typed) ? (
        <p className="dim-faint" role="status">
          {PROBLEM_TEXT[problem]}
        </p>
      ) : null}
      <div className="row">
        <Button
          variant="primary"
          size="sm"
          icon={props.submit === 'choose' ? Check : interactive ? SquareTerminal : Play}
          disabled={props.disabled || !info.can_run || problem !== undefined}
          onClick={() =>
            agent &&
            props.onRun({ agent, cwd, mode, ...(interactive ? { interactive: true } : {}) }, label)
          }
        >
          {props.submit === 'choose'
            ? 'Use this agent'
            : interactive
              ? 'Open in a new window'
              : 'Run on this agent'}
        </Button>
      </div>
    </div>
  );
}
