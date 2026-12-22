import type { AnalysisResult } from '../../api/sched';
import { Badge } from '../ui/primitives';
import { PlanProgress } from './PlanProgress';
import { Collapse } from 'shineout';
import { Tip } from '../ui/tip';

function List({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="sched-analysis-block">
      <h4>{title}</h4>
      <ul>
        {items.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
    </div>
  );
}

/** What the analysis found, in the order a person decides: understanding, gaps, then the proposed split. */
export function AnalysisView({ result }: { result: AnalysisResult }) {
  const names = new Map(result.subtasks.map((s) => [s.key, s.title]));
  const planned = result.mode === 'plan';
  return (
    <div className="sched-analysis">
      {result.summary ? <p>{result.summary}</p> : null}
      {planned && result.workspace ? (
        <p className="dim-faint">Project: {result.workspace}</p>
      ) : null}
      {planned && result.converged === false ? (
        <p className="sched-warn" role="status">
          {result.blocked
            ? 'It needs your answers before it can plan.'
            : `It stopped before the critic was satisfied (${result.llm_calls} of ${result.budget} calls). Check the open issues below.`}
        </p>
      ) : null}
      <List title="Assumptions" items={result.assumptions} />
      <List title="Acceptance" items={result.acceptance} />
      <div className="sched-analysis-block">
        <h4>{result.needs_split ? `Proposed split (${result.subtasks.length})` : 'Split'}</h4>
        {result.needs_split ? (
          <ol className="sched-analysis-steps">
            {result.subtasks.map((s) => (
              <li key={s.key}>
                <strong>{s.title}</strong>
                {s.depends_on.length > 0 ? (
                  <Badge>after {s.depends_on.map((k) => names.get(k) ?? k).join(', ')}</Badge>
                ) : null}
                {s.needs && s.needs.length > 0 ? <Badge>{s.needs.join(', ')}</Badge> : null}
                <p className="dim">{s.description}</p>
                {s.acceptance.length > 0 ? (
                  <p className="dim-faint">Done when: {s.acceptance.join('; ')}</p>
                ) : null}
                {s.suggested && s.suggested.length > 0 ? (
                  <ul className="sched-suggested" aria-label="Suggested people">
                    {s.suggested.map((c) => (
                      <Tip key={c.user_id} tip={c.reason}>
                        <li>
                          <strong>{c.user_id}</strong>{' '}
                          <Badge>{Math.round(c.confidence * 100)}%</Badge>
                          <span className="dim-faint"> {c.reason}</span>
                        </li>
                      </Tip>
                    ))}
                  </ul>
                ) : planned ? (
                  <p className="dim-faint">
                    No one has readable memory or a matching role for this yet.
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        ) : (
          <p className="dim">One person can do it as a single task. {result.reason}</p>
        )}
        {result.open_issues && result.open_issues.length > 0 ? (
          <ul className="sched-open-issues" aria-label="Open issues">
            {result.open_issues.map((i) => (
              <li key={`${i.kind}-${i.subtask ?? ''}-${i.note}`}>
                <Badge tone="warning">{i.kind}</Badge>
                {i.subtask ? (
                  <span className="dim"> {names.get(i.subtask) ?? i.subtask}</span>
                ) : null}
                <span className="dim"> {i.note}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {result.degraded ? (
          <p className="dim-faint" role="status">
            The proposed split was not usable, so it is kept as one task. {result.reason}
          </p>
        ) : null}
      </div>
      {planned && result.trace && result.trace.length > 0 ? (
        <Collapse>
          <Collapse.Item
            keygen="trace"
            title={`How the plan was made (${result.llm_calls} of ${result.budget} calls, ${result.rounds} round${result.rounds === 1 ? '' : 's'})`}
          >
            <PlanProgress trace={result.trace} budget={result.budget} />
          </Collapse.Item>
        </Collapse>
      ) : null}
    </div>
  );
}
