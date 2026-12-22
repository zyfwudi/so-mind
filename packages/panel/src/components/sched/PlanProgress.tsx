import type { PlanStep } from '../../api/sched';

const LABEL: Record<PlanStep['role'], string> = {
  recall: 'Read the project background',
  analyst: 'Analysed the requirement',
  explorer: 'Asked the code',
  decomposer: 'Split the work',
  matcher: 'Matched people',
  critic: 'Reviewed the plan',
};

/** What a step found, in words. Only counts and flags exist in a step, so this can say no more than that. */
function detail(s: PlanStep): string {
  switch (s.role) {
    case 'recall':
      return s.background
        ? `${s.background} items readable${s.workspace ? ', for the project' : ''}`
        : 'nothing readable';
    case 'analyst':
      return [
        s.questions ? `${s.questions} question${s.questions === 1 ? '' : 's'}` : '',
        s.code_questions ? `${s.code_questions} about the code` : '',
        s.blocking ? 'needs your answer first' : '',
      ]
        .filter(Boolean)
        .join(', ');
    case 'explorer':
      return `${s.answered} answered`;
    case 'decomposer':
      return s.degraded
        ? 'the split was unusable'
        : `${s.subtasks} subtask${s.subtasks === 1 ? '' : 's'}`;
    case 'matcher':
      return `${s.matched} with a suggested person`;
    case 'critic':
      return s.passed ? 'passed' : `${s.issues}`;
  }
}

/** The planner's finished steps so far, one line each, with the model calls spent and the limit. */
export function PlanProgress(props: { trace: PlanStep[]; budget?: number; running?: boolean }) {
  const { trace, budget, running } = props;
  const used = trace.length ? trace[trace.length - 1].calls : 0;
  return (
    <div className="sched-plan-progress" role="status">
      <p className="dim">
        {running ? 'Planning…' : 'How the plan was made'} {used}
        {budget ? ` of ${budget}` : ''} model call{used === 1 ? '' : 's'} used
      </p>
      <ol>
        {trace.map((s, i) => (
          // A step has no id of its own; its position in the trace is stable.
          // biome-ignore lint/suspicious/noArrayIndexKey: steps are append-only
          <li key={i}>
            <strong>{LABEL[s.role]}</strong>
            {s.round ? <span className="dim-faint"> round {s.round}</span> : null}
            <span className="dim"> {detail(s)}</span>
            <span className="dim-faint"> {s.ms} ms</span>
          </li>
        ))}
        {running ? <li className="dim-faint">working…</li> : null}
      </ol>
    </div>
  );
}
