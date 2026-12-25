import { Link } from 'react-router-dom';
import type { Executor, RunPlan } from '../../api/sched';
import { shortPath } from '../../lib/sched/local';
import { Segmented } from '../ui/primitives';
import { SelectField } from '../ui/select';
import { LocalAgentPicker } from './LocalAgentPicker';

type Kind = RunPlan['kind'];

const NEW: Record<Kind, RunPlan> = {
  self: { kind: 'self' },
  agent: { kind: 'agent', agent: 'claude', cwd: '', mode: 'read' },
  executor: { kind: 'executor', executor_id: '' },
};

/**
 * Settings of the node that does a task's work. Choosing here only records the choice on the
 * task; nothing starts until the person presses Run on the card, which asks again.
 */
export function ExecutorFields(props: {
  run: RunPlan;
  executors: readonly Executor[];
  readOnly: boolean;
  onChange: (run: RunPlan) => void;
}) {
  const { run } = props;
  return (
    <div className="stack">
      <Segmented<Kind>
        label="Who does it"
        value={run.kind}
        onChange={(k) => k !== run.kind && props.onChange(NEW[k])}
        options={[
          { value: 'self', label: 'Me', disabled: props.readOnly },
          { value: 'agent', label: 'Coding agent', disabled: props.readOnly },
          { value: 'executor', label: 'Digital employee', disabled: props.readOnly },
        ]}
      />
      {run.kind === 'self' ? (
        <p className="dim">
          You do the task yourself and mark it done. The memory chain still tells you what to pull.
        </p>
      ) : null}
      {run.kind === 'agent' ? (
        <>
          {run.cwd ? (
            <p className="dim">
              Now: {run.agent === 'codex' ? 'Codex' : 'Claude Code'} in {shortPath(run.cwd)},{' '}
              {run.mode === 'edit' ? 'may edit files' : 'read only'}
              {run.interactive ? ', in a new window' : ''}.
            </p>
          ) : (
            <p className="dim">Choose the agent and its folder below.</p>
          )}
          <LocalAgentPicker
            submit="choose"
            disabled={props.readOnly}
            onRun={(c) =>
              props.onChange({
                kind: 'agent',
                agent: c.agent,
                cwd: c.cwd,
                mode: c.mode,
                ...(c.interactive ? { interactive: true } : {}),
              })
            }
          />
        </>
      ) : null}
      {run.kind === 'executor' ? (
        props.executors.length === 0 ? (
          <p className="dim">
            You have no digital employee yet. <Link to="/executors">Register one</Link>.
          </p>
        ) : (
          <div className="chain-field">
            <span>Digital employee</span>
            <SelectField
              label="Digital employee"
              value={run.executor_id}
              placeholder="Choose one…"
              disabled={props.readOnly}
              options={props.executors.map((e) => ({
                value: e.id,
                label: `${e.name} (${e.target})`,
              }))}
              onChange={(v) => props.onChange({ kind: 'executor', executor_id: v })}
            />
            <label className="row">
              <input
                type="checkbox"
                checked={run.auto === true}
                disabled={props.readOnly || !run.executor_id}
                onChange={(e) => props.onChange({ ...run, auto: e.target.checked })}
              />
              Start once when prerequisites and memory consent are ready
            </label>
            {run.auto ? (
              <p className="dim">Saving authorizes the first execution on this registered employee when the local event flow is enabled. Failed or lost attempts require your review.</p>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}
