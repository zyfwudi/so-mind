import { RefreshCw, Scissors, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { AnalysisOptions, Intake } from '../../api/sched';
import { sched } from '../../api/sched';
import { errMsg } from '../../lib/format';
import { useFeedback } from '../ui/feedback';
import { Badge, Button, Card } from '../ui/primitives';
import { type AnalysisChoice, AnalysisChoiceFields } from './AnalysisChoice';
import { AnalysisView } from './AnalysisView';
import { PlanProgress } from './PlanProgress';
import { TextArea } from '../ui/fields';

const POLL_MS = 2000;

/** Run the chosen way on one intake. Returns when a quick analysis is done, or an agent one has started. */
export async function runChoice(intakeId: string, choice: AnalysisChoice, answers?: string) {
  if (choice.mode === 'skip') return sched.split(intakeId);
  return sched.analyze(intakeId, {
    mode: choice.mode,
    ...(choice.mode === 'agent' || choice.mode === 'plan'
      ? {
          ...(choice.agent ? { agent: choice.agent } : {}),
          ...(choice.cwd ? { cwd: choice.cwd } : {}),
        }
      : {}),
    ...(choice.mode === 'plan' && choice.workspace ? { workspace: choice.workspace } : {}),
    ...(answers?.trim() ? { answers } : {}),
  });
}

/**
 * A requirement waiting to be split. How it is analysed was chosen when it was submitted, so this
 * card only shows where that stands and what came out. Choosing again is an explicit step.
 */
export function RequirementCard(props: {
  intake: Intake;
  options: AnalysisOptions;
  onChanged: () => void;
}) {
  const { intake, options, onChanged } = props;
  const { toast, confirm } = useFeedback();
  const state = intake.metadata.analysis;
  const running = state?.status === 'running';
  const [busy, setBusy] = useState(false);
  const [answers, setAnswers] = useState('');
  const [again, setAgain] = useState(false);
  const [choice, setChoice] = useState<AnalysisChoice | null>(null);
  const pick = useCallback((c: AnalysisChoice | null) => setChoice(c), []);

  // A background analysis reports through the intake, so look again until it leaves "running".
  useEffect(() => {
    if (!running) return;
    const t = setInterval(onChanged, POLL_MS);
    return () => clearInterval(t);
  }, [running, onChanged]);

  async function act(fn: () => Promise<unknown>, done?: string) {
    setBusy(true);
    try {
      await fn();
      if (done) toast('success', done);
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function discard() {
    const ok = await confirm({
      title: 'Discard this requirement?',
      body: 'It was never split, so nothing else is affected.',
      confirmLabel: 'Discard',
      danger: true,
    });
    if (ok) await act(() => sched.discardIntake(intake.id), 'Discarded');
  }

  async function reanalyse() {
    if (!choice) return;
    await act(async () => {
      const res = await runChoice(intake.id, choice, answers);
      setAgain(false);
      if ('status' in res && res.status === 'failed')
        toast('error', res.error ?? 'The analysis failed');
    });
  }

  async function split() {
    setBusy(true);
    try {
      const res = await sched.split(intake.id);
      toast(
        'success',
        res.needs_split ? `Split into ${res.tasks.length - 1} tasks` : 'Added as one task',
      );
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
      setBusy(false);
    }
  }

  const result = state?.status === 'ready' ? state.result : undefined;
  const hasQuestions = (result?.questions.length ?? 0) > 0;
  const failed = state?.status === 'failed';

  return (
    <Card className="sched-task">
      <div className="sched-task-head">
        <h3>{intake.content.split('\n')[0].slice(0, 80)}</h3>
        {state ? (
          <Badge tone={failed ? 'danger' : state.status === 'ready' ? 'accent' : 'warning'}>
            {running
              ? state.mode === 'plan'
                ? 'Planning…'
                : 'Analysing…'
              : failed
                ? 'Analysis failed'
                : state.mode === 'plan'
                  ? 'Planned'
                  : 'Analysed'}
          </Badge>
        ) : (
          <Badge>Not analysed</Badge>
        )}
      </div>
      <p className="dim sched-desc">{intake.content}</p>

      {running && state.mode === 'plan' ? (
        <PlanProgress trace={state.trace ?? []} budget={state.budget} running />
      ) : running ? (
        <p className="dim" role="status">
          {state.mode === 'agent'
            ? `${state.agent === 'codex' ? 'Codex' : 'Claude Code'} is reading ${state.folder ?? 'the folder'} and analysing this. It can take a few minutes.`
            : 'Analysing…'}
        </p>
      ) : null}
      {failed ? (
        <p className="sched-warn" role="alert">
          {state.error ?? 'The analysis failed.'} You can analyse again or split it without
          analysis.
        </p>
      ) : null}

      {result ? (
        <>
          <AnalysisView result={result} />
          {state?.context_count === 0 ? (
            <p className="dim-faint">No memory you can read was used for this analysis.</p>
          ) : null}
          {hasQuestions ? (
            <div className="sched-field">
              <label htmlFor={`answers-${intake.id}`}>Questions to settle</label>
              <ul className="sched-analysis-questions">
                {result.questions.map((q) => (
                  <li key={q}>{q}</li>
                ))}
              </ul>
              <TextArea
                id={`answers-${intake.id}`}
                rows={3}
                placeholder="Your answers, then analyse again…"
                value={answers}
                onChange={(e) => {
                  setAnswers(e.target.value);
                  setAgain(true);
                }}
              />
            </div>
          ) : null}
        </>
      ) : null}

      {again && !running ? (
        <div className="stack">
          <AnalysisChoiceFields options={options} allowSkip={false} onChange={pick} />
          <div className="row">
            <Button
              variant="primary"
              size="sm"
              icon={RefreshCw}
              disabled={busy || !choice}
              onClick={() => void reanalyse()}
            >
              {state ? 'Analyse again' : 'Analyse'}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setAgain(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      <div className="row sched-actions">
        <Button
          variant="primary"
          size="sm"
          icon={Scissors}
          disabled={busy || running}
          onClick={() => void split()}
        >
          {result ? 'Split into tasks' : 'Split without analysis'}
        </Button>
        {!again && !running ? (
          <Button size="sm" icon={RefreshCw} disabled={busy} onClick={() => setAgain(true)}>
            {!state ? 'Analyse…' : hasQuestions ? 'Answer and analyse again' : 'Analyse again'}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="danger"
          icon={Trash2}
          disabled={busy || running}
          onClick={() => void discard()}
        >
          Discard
        </Button>
      </div>
    </Card>
  );
}
