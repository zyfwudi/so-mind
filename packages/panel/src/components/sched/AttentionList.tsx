import { Sparkles } from 'lucide-react';
import { useState } from 'react';
import type { Advice, AttentionSignal, Executor } from '../../api/sched';
import { sched } from '../../api/sched';
import { errMsg } from '../../lib/format';
import { useFeedback } from '../ui/feedback';
import { Badge, Button } from '../ui/primitives';
import { AdviceCard } from './AdviceCard';

const LABEL: Record<
  AttentionSignal['kind'],
  { text: string; tone: 'danger' | 'warning' | 'accent' }
> = {
  circuit_broken: { text: 'Stopped after repeated failures', tone: 'danger' },
  dependency_dead: { text: 'A task it depends on will not finish', tone: 'danger' },
  last_lost: { text: 'The last attempt was lost', tone: 'warning' },
  last_failed: { text: 'The last attempt failed', tone: 'warning' },
  dependency_ready: { text: 'Ready to start', tone: 'accent' },
};

/** The facts behind a signal, as a sentence. Counts and ids only, so it is safe to show anywhere. */
function describe(s: AttentionSignal): string {
  const f = s.facts;
  if (s.kind === 'dependency_dead') {
    return `Depends on ${f.waiting_on?.map((w) => `'${w.title}' (${w.status})`).join(', ') ?? 'a task that was dropped'}.`;
  }
  if (s.kind === 'dependency_ready') return 'Everything it depends on is done.';
  const tries = `${f.failures ?? 0} of ${f.limit ?? 3} failed attempts`;
  return f.last_error ? `${tries}. Last error: ${f.last_error}` : `${tries}.`;
}

/**
 * Tasks of yours that need a look, found by rules alone: listing them costs no LLM call. Only
 * pressing "Ask orchestrator" on one runs the model.
 */
export function AttentionList(props: {
  signals: AttentionSignal[];
  advice: Advice[];
  executors: Executor[];
  canOrchestrate: boolean;
  onChanged: () => void;
}) {
  const { signals, advice, executors, canOrchestrate, onChanged } = props;
  const { toast } = useFeedback();
  const [asking, setAsking] = useState<string>();

  async function ask(taskId: string) {
    setAsking(taskId);
    try {
      await sched.advise(taskId);
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setAsking(undefined);
    }
  }

  // Advice for a task that no longer raises a signal still needs a decision, so it is listed too.
  const open = advice.filter(
    (a) => a.status === 'open' || a.status === 'running' || a.status === 'failed',
  );
  const shown = new Set(signals.map((s) => s.task_id));
  const orphans = open.filter((a) => !shown.has(a.task_id));
  if (signals.length === 0 && orphans.length === 0) return null;

  return (
    <section className="sched-section sched-attention" aria-label="Needs attention">
      <h2 className="sched-section-title">
        Needs attention <Badge>{signals.length + orphans.length}</Badge>
      </h2>
      <p className="dim">
        Found by rules, with no LLM call. Ask the orchestrator for a suggestion; it only proposes,
        and you decide.
      </p>
      <ul className="sched-list sched-attention-list">
        {signals.map((s) => {
          const mine = open.find((a) => a.task_id === s.task_id);
          return (
            <li key={s.task_id} className="sched-attention-row">
              <div className="sched-row-main">
                <strong>{s.title}</strong>
                <span>
                  <Badge tone={LABEL[s.kind].tone}>{LABEL[s.kind].text}</Badge>
                </span>
                <span className="dim">{describe(s)}</span>
              </div>
              {mine ? (
                <AdviceCard advice={mine} executors={executors} onChanged={onChanged} />
              ) : (
                <Button
                  size="sm"
                  icon={Sparkles}
                  disabled={!canOrchestrate || asking === s.task_id}
                  title={
                    canOrchestrate
                      ? undefined
                      : 'Needs an LLM. Start the scheduler with SO_SCHED_LLM=gateway.'
                  }
                  onClick={() => void ask(s.task_id)}
                >
                  {asking === s.task_id ? 'Asking…' : 'Ask orchestrator'}
                </Button>
              )}
            </li>
          );
        })}
        {orphans.map((a) => (
          <li key={a.id} className="sched-attention-row">
            <AdviceCard advice={a} executors={executors} onChanged={onChanged} />
          </li>
        ))}
      </ul>
    </section>
  );
}
