import { Check, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Advice, Executor } from '../../api/sched';
import { sched } from '../../api/sched';
import { errMsg } from '../../lib/format';
import { useFeedback } from '../ui/feedback';
import { Badge, Button } from '../ui/primitives';
import { SelectField } from '../ui/select';
import { Collapse } from 'shineout';

const POLL_MS = 2000;

const TITLE: Record<string, string> = {
  redispatch: 'Try again',
  reassign: 'Give it to someone else',
  hand_to_human: 'Do it yourself',
  dispatch_next: 'Start the next tasks',
  ask_human: 'A question for you',
  wait: 'Wait',
};

/** What accepting does, in the words of the button a person would otherwise press. */
const EFFECT: Record<string, string> = {
  redispatch: 'Starts a new attempt on the same program.',
  reassign: 'Reassigns the task. Nothing starts.',
  hand_to_human: 'Nothing changes. The task stays on your list.',
  dispatch_next: 'Starts the named tasks on the program you choose.',
  ask_human: 'Nothing changes. Answer it yourself.',
  wait: 'Nothing changes.',
};

function stepLabel(s: Advice['trace'][number]): string {
  if (s.propose) return `proposed ${s.propose}`;
  if (s.note) return s.note;
  const detail = s.unavailable
    ? 'unavailable'
    : s.error
      ? s.error
      : s.count !== undefined
        ? `${s.count} found`
        : 'done';
  return `${s.tool}: ${detail}${s.ms !== undefined ? ` (${s.ms} ms)` : ''}`;
}

/**
 * What the orchestrator proposes for one task. It only proposes: nothing here changes a task until
 * Accept is pressed, and Accept makes the same calls a person would, so every guard still applies.
 */
export function AdviceCard(props: {
  advice: Advice;
  executors: Executor[];
  onChanged: () => void;
}) {
  const { advice, executors, onChanged } = props;
  const { toast, confirm } = useFeedback();
  const [busy, setBusy] = useState(false);
  const [executorId, setExecutorId] = useState('');
  const p = advice.proposal;
  const needsExecutor = p.kind === 'dispatch_next';

  useEffect(() => {
    if (advice.status !== 'running') return;
    const t = setInterval(onChanged, POLL_MS);
    return () => clearInterval(t);
  }, [advice.status, onChanged]);

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await fn();
      toast('success', done);
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function accept() {
    const ok = await confirm({
      title: `${TITLE[p.kind ?? 'wait'] ?? 'Accept'}?`,
      body: `${EFFECT[p.kind ?? 'wait'] ?? ''} It is done as you, with the same checks as doing it by hand.`,
      confirmLabel: 'Accept',
    });
    if (ok) await act(() => sched.acceptAdvice(advice.id, executorId || undefined), 'Done');
  }

  if (advice.status === 'running') {
    return (
      <div className="sched-advice" role="status">
        <p className="dim">The orchestrator is looking at this task…</p>
      </div>
    );
  }

  if (advice.status === 'failed') {
    return (
      <div className="sched-advice" role="alert">
        <p className="sched-warn">{advice.error ?? 'The orchestrator could not finish.'}</p>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void act(() => sched.dismissAdvice(advice.id), 'Closed')}
        >
          Close
        </Button>
      </div>
    );
  }

  return (
    <div className="sched-advice">
      <div className="sched-advice-head">
        <strong>{TITLE[p.kind ?? 'wait'] ?? 'Advice'}</strong>
        <Badge>
          {advice.llm_calls} LLM {advice.llm_calls === 1 ? 'call' : 'calls'}
        </Badge>
        {p.to ? <Badge tone="accent">to {p.to}</Badge> : null}
      </div>
      {p.reason ? <p>{p.reason}</p> : null}
      {p.question ? <p className="dim">{p.question}</p> : null}
      <p className="dim-faint">{EFFECT[p.kind ?? 'wait']}</p>
      {advice.trace.length > 0 ? (
        <Collapse className="sched-advice-trace">
          <Collapse.Item keygen="trace" title={`How it got there (${advice.trace.length} steps)`}>
            <ol>
              {advice.trace.map((s) => (
                <li key={s.step}>{stepLabel(s)}</li>
              ))}
            </ol>
          </Collapse.Item>
        </Collapse>
      ) : null}
      {needsExecutor ? (
        <div className="sched-field">
          <label htmlFor={`adv-exec-${advice.id}`}>Start them on</label>
          <SelectField
            id={`adv-exec-${advice.id}`}
            label="Start them on"
            value={executorId}
            placeholder="Choose a program"
            options={executors.map((e) => ({ value: e.id, label: `${e.name} (${e.target})` }))}
            onChange={setExecutorId}
          />
        </div>
      ) : null}
      <div className="row sched-actions">
        <Button
          variant="primary"
          size="sm"
          icon={Check}
          disabled={busy || (needsExecutor && !executorId)}
          onClick={() => void accept()}
        >
          Accept
        </Button>
        <Button
          size="sm"
          icon={X}
          disabled={busy}
          onClick={() => void act(() => sched.dismissAdvice(advice.id), 'Dismissed')}
        >
          Dismiss
        </Button>
      </div>
    </div>
  );
}
