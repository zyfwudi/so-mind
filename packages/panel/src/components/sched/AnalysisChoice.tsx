import { Scissors, Sparkles, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  AnalysisMode,
  AnalysisOptions,
  LocalAgent,
  LocalInfo,
  ProjectChoice,
} from '../../api/sched';
import { sched } from '../../api/sched';
import { errMsg } from '../../lib/format';
import {
  PROBLEM_TEXT,
  choiceProblem,
  defaultAgent,
  installedAgents,
  shortPath,
  workspacesFor,
} from '../../lib/sched/local';
import { projectOptions, projectSource } from '../../lib/sched/projects';
import { CheckField, TextInput } from '../ui/fields';
import { Segmented } from '../ui/primitives';
import { SelectField } from '../ui/select';

/** How a requirement is handled. `skip` splits it right away, without analysing. */
export type AnalysisChoice =
  | { mode: 'skip' }
  | { mode: 'quick' }
  | { mode: 'agent'; agent: LocalAgent; cwd: string }
  | { mode: 'plan'; workspace?: string; agent?: LocalAgent; cwd?: string };

type Mode = AnalysisMode | 'skip';

const KEY = 'so-sched.analysis-choice';
const OTHER = '__other__';

interface Saved {
  mode?: Mode;
  agent?: LocalAgent;
  folder?: string;
  project?: string;
  readCode?: boolean;
}

function readSaved(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved;
  } catch {
    return {};
  }
}

const save = (patch: Saved) =>
  localStorage.setItem(KEY, JSON.stringify({ ...readSaved(), ...patch }));

/** The last valid choice, else the best way this scheduler can offer. */
function firstMode(options: AnalysisOptions, allowSkip: boolean, saved: Saved): Mode {
  const ok = (m: Mode | undefined): m is Mode =>
    m === 'plan'
      ? options.plan
      : m === 'quick'
        ? options.quick
        : m === 'agent'
          ? options.agent
          : m === 'skip'
            ? allowSkip
            : false;
  if (ok(saved.mode)) return saved.mode;
  return options.plan ? 'plan' : options.quick ? 'quick' : options.agent ? 'agent' : 'skip';
}

/** A read-only coding agent and the folder it may read. Reports null until both are valid. */
function AgentFolder(props: {
  options: AnalysisOptions;
  idPrefix: string;
  initial: Saved;
  onChange: (pick: { agent: LocalAgent; cwd: string } | null) => void;
}) {
  const { options, idPrefix, initial, onChange } = props;
  const [info, setInfo] = useState<LocalInfo>();
  const [error, setError] = useState<string>();
  const [agent, setAgent] = useState<LocalAgent | undefined>(initial.agent);
  const [folder, setFolder] = useState('');
  const [typed, setTyped] = useState('');

  // biome-ignore lint/correctness/useExhaustiveDependencies: `initial` is read once, at first load
  useEffect(() => {
    if (info || !options.agent) return;
    sched.local(false).then(
      (next) => {
        setInfo(next);
        setAgent((cur) =>
          cur && next.agents.some((a) => a.id === cur && a.installed) ? cur : defaultAgent(next),
        );
        const last = initial.folder;
        if (last) {
          const known = next.workspaces.some((w) => w.path === last);
          setFolder(known ? last : OTHER);
          if (!known) setTyped(last);
        }
      },
      (e) => setError(errMsg(e)),
    );
  }, [info, options.agent]);

  const installed = info ? installedAgents(info) : [];
  const spaces = info && agent ? workspacesFor(info, agent) : [];
  const cwd = folder === OTHER ? typed.trim() : folder;
  const problem = choiceProblem({ agent, cwd });

  useEffect(() => {
    if (agent && !problem) {
      save({ agent, folder: cwd });
      onChange({ agent, cwd });
    } else onChange(null);
  }, [agent, cwd, problem, onChange]);

  return (
    <>
      {error ? (
        <p className="dim" role="alert">
          Could not look for agents on this machine. {error}
        </p>
      ) : null}
      {info && installed.length === 0 ? (
        <p className="dim">No coding agent was found. Install Claude Code or Codex first.</p>
      ) : null}
      {installed.length > 0 ? (
        <>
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
            <label htmlFor={`${idPrefix}-folder`}>Project folder</label>
            <SelectField
              id={`${idPrefix}-folder`}
              label="Project folder"
              value={folder}
              placeholder="Choose a folder"
              options={[
                ...spaces.map((w) => ({
                  value: w.path,
                  label: `${w.name} (${shortPath(w.path)})`,
                })),
                { value: OTHER, label: 'Another folder…' },
              ]}
              onChange={setFolder}
            />
          </div>
          {folder === OTHER ? (
            <div className="sched-field">
              <label htmlFor={`${idPrefix}-typed`}>Folder (full path)</label>
              <TextInput
                id={`${idPrefix}-typed`}
                placeholder="/Users/you/project"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            </div>
          ) : null}
          {problem && (folder || typed) ? (
            <p className="dim-faint" role="status">
              {PROBLEM_TEXT[problem]}
            </p>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/**
 * Pick how a requirement is handled. It only reports a choice (or null while one is incomplete), so
 * the same fields serve the submit form and "analyse again". A way this scheduler cannot offer is
 * shown disabled, with the reason.
 */
export function AnalysisChoiceFields(props: {
  options: AnalysisOptions;
  allowSkip: boolean;
  onChange: (choice: AnalysisChoice | null) => void;
}) {
  const { options, allowSkip, onChange } = props;
  const [saved] = useState(readSaved);
  const [mode, setMode] = useState<Mode>(() => firstMode(options, allowSkip, saved));
  const [projects, setProjects] = useState<ProjectChoice[]>();
  const [project, setProject] = useState(saved.project ?? '');
  const [readCode, setReadCode] = useState(saved.readCode === true && options.agent);
  const [pick, setPick] = useState<{ agent: LocalAgent; cwd: string } | null>(null);

  useEffect(() => {
    if (mode !== 'plan' || projects) return;
    sched.workspaces().then(
      (r) => setProjects(projectOptions(r.items, saved.project)),
      () => setProjects(projectOptions([], saved.project)),
    );
  }, [mode, projects, saved.project]);

  useEffect(() => {
    save({ mode });
    if (mode === 'plan') {
      save({ project, readCode });
      const ws = project ? { workspace: project } : {};
      if (readCode) return onChange(pick ? { mode: 'plan', ...ws, ...pick } : null);
      return onChange({ mode: 'plan', ...ws });
    }
    if (mode === 'agent') return onChange(pick ? { mode: 'agent', ...pick } : null);
    onChange({ mode });
  }, [mode, project, readCode, pick, onChange]);

  const ways: {
    value: Mode;
    icon: typeof Users;
    title: string;
    text: string;
    off?: boolean;
    hint?: string;
  }[] = [
    {
      value: 'plan',
      icon: Users,
      title: 'Plan with the team',
      text: 'Splits the work, with dependencies, and suggests who takes each part.',
      off: !options.plan,
      hint: 'Needs an LLM',
    },
    {
      value: 'quick',
      icon: Sparkles,
      title: 'Quick analysis',
      text: 'One LLM call. Fast and cheap, does not read code.',
      off: !options.quick,
      hint: 'Needs an LLM',
    },
    ...(allowSkip
      ? [
          {
            value: 'skip' as const,
            icon: Scissors,
            title: 'Split right away',
            text: 'No analysis. At most one call.',
          },
        ]
      : []),
  ];

  return (
    <div className="sched-choice">
      <div className="sched-ways" role="radiogroup" aria-label="How to handle it">
        {ways.map((w) => (
          // biome-ignore lint/a11y/useSemanticElements: a card-shaped radio; native radios cannot be laid out like this
          <button
            key={w.value}
            type="button"
            role="radio"
            aria-checked={mode === w.value}
            disabled={w.off}
            className={mode === w.value ? 'sched-way on' : 'sched-way'}
            onClick={() => setMode(w.value)}
          >
            <w.icon size={16} strokeWidth={1.75} aria-hidden />
            <span className="sched-way-title">{w.title}</span>
            <span className="sched-way-text">
              {w.off ? `${w.hint}. Start the scheduler with SO_SCHED_LLM=gateway.` : w.text}
            </span>
          </button>
        ))}
      </div>

      {mode === 'plan' ? (
        <div className="sched-options">
          <div className="sched-options-row">
            <div className="sched-field">
              <label htmlFor="plan-project">Project</label>
              <SelectField
                id="plan-project"
                label="Project"
                value={project}
                options={[
                  { value: '', label: 'No project' },
                  ...(projects ?? []).map((p) => ({
                    value: p.key,
                    label: `${p.label} (${p.key})${p.from.length ? `, ${projectSource(p)}` : ''}`,
                  })),
                ]}
                onChange={setProject}
              />
              <span className="dim-faint">
                {projects && projects.length === 0
                  ? 'None found yet. One appears once a task of yours names it, or a folder here has a git remote.'
                  : 'Its description, docs and lessons become the background.'}
              </span>
            </div>
          </div>
          <CheckField checked={readCode} disabled={!options.agent} onChange={setReadCode}>
            Let a local agent read the code to answer questions
            {!options.agent ? ' (only when the scheduler runs on your own computer)' : ''}
          </CheckField>
          {readCode ? (
            <AgentFolder options={options} idPrefix="plan" initial={saved} onChange={setPick} />
          ) : null}
          <p className="dim-faint sched-options-note">
            It stops when the plan holds up or its call limit is reached, and shows how many calls
            it used. It only proposes: you confirm who does what.
          </p>
        </div>
      ) : null}
    </div>
  );
}
