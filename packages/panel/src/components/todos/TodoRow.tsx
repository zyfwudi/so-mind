import { AlertTriangle, ChevronDown, ChevronRight, FolderGit2 } from 'lucide-react';
import type { Todo, TodoParent } from '../../api/sched';
import { taskPlans, taskWorkspace } from '../../api/sched';
import { type Stage, STEPS, attentionText, share, stageOf, toneOf } from '../../lib/sched/stage';
import { Badge } from '../ui/primitives';
import { Tip } from '../ui/tip';

/** Four dots, one per step: filled up to where the task is. */
export function StepDots({ stage }: { stage: Stage }) {
  return (
    <span
      className="todo-dots"
      role="img"
      aria-label={`${stage.label}. Step ${Math.min(stage.at + 1, 4)} of 4`}
    >
      {STEPS.map((s, i) => (
        <Tip key={s} tip={s}>
          <span
            className={[
              'todo-dot',
              i < stage.at ? 'on' : '',
              i === stage.at ? 'at' : '',
              stage.attention && i === stage.at ? 'warn' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          />
        </Tip>
      ))}
    </span>
  );
}

const WHO = { claude: 'Claude Code', codex: 'Codex' } as const;

/** Who does the task, in one or two words. */
export function doer(
  todo: Pick<Todo, 'task'>,
  executorName: (id: string) => string | undefined,
): string {
  const run = todo.task ? taskPlans(todo.task).run : undefined;
  if (!run || run.kind === 'self') return 'Me';
  if (run.kind === 'agent') return WHO[run.agent];
  return executorName(run.executor_id) ?? 'Digital employee';
}

/** One task, small enough that dozens fit. Click opens its details. */
export function TodoRow(props: {
  todo: Todo;
  selected: boolean;
  /** The project label is hidden under a collection that already shows the same one. */
  showProject: boolean;
  executorName: (id: string) => string | undefined;
  onOpen: () => void;
}) {
  const { todo } = props;
  const task = todo.task;
  if (!task) return null;
  const stage = stageOf(todo);
  const ws = taskWorkspace(task);
  const chain = taskPlans(task).memory?.chain?.name;
  return (
    <li>
      <button
        type="button"
        className={['todo-row', props.selected ? 'sel' : '', stage.attention ? 'needs' : '']
          .filter(Boolean)
          .join(' ')}
        data-tone={toneOf(stage)}
        aria-current={props.selected ? 'true' : undefined}
        onClick={props.onOpen}
      >
        <span className="todo-row-top">
          <span className="todo-title">{task.title}</span>
          <StepDots stage={stage} />
        </span>
        <span className="todo-row-meta">
          {stage.attention ? (
            <span className="todo-flag">
              <AlertTriangle size={12} strokeWidth={2} aria-hidden />
              {attentionText(stage.attention)}
            </span>
          ) : (
            <span className="dim">{stage.label}</span>
          )}
          {props.showProject && ws ? (
            <Tip tip={ws.key}>
              <span className="todo-ws">
                <FolderGit2 size={11} strokeWidth={1.75} aria-hidden />
                {ws.label}
              </span>
            </Tip>
          ) : null}
          <span className="todo-tags">
            <Badge>{doer(todo, props.executorName)}</Badge>
            <Badge>{chain ?? 'Auto'}</Badge>
          </span>
        </span>
      </button>
    </li>
  );
}

/** A collection's header row: its title, project, how far it has got, and whether it still takes tasks. */
export function CollectionRow(props: {
  parent: TodoParent;
  count: number;
  open: boolean;
  selected: boolean;
  needs: number;
  onToggle: () => void;
  onOpen: () => void;
}) {
  const { parent } = props;
  const Chevron = props.open ? ChevronDown : ChevronRight;
  return (
    <div className={props.selected ? 'todo-group sel' : 'todo-group'}>
      <button
        type="button"
        className="todo-group-toggle"
        aria-expanded={props.open}
        aria-label={props.open ? `Collapse ${parent.title}` : `Expand ${parent.title}`}
        onClick={props.onToggle}
      >
        <Chevron size={14} strokeWidth={2} aria-hidden />
      </button>
      <button
        type="button"
        className="todo-group-main"
        aria-current={props.selected ? 'true' : undefined}
        onClick={props.onOpen}
      >
        <span className="todo-group-top">
          <span className="todo-title">{parent.title}</span>
          {parent.open ? <Badge tone="accent">open</Badge> : null}
          {props.needs > 0 ? (
            <span className="todo-flag">
              <AlertTriangle size={12} strokeWidth={2} aria-hidden />
              {props.needs}
            </span>
          ) : null}
        </span>
        <span className="todo-group-meta">
          <span className="todo-bar" aria-hidden>
            <span style={{ width: `${Math.round(share(parent.done, parent.total) * 100)}%` }} />
          </span>
          <span className="dim">
            {parent.done}/{parent.total} done · {props.count} yours
          </span>
          {parent.workspace ? (
            <Tip tip={parent.workspace.key}>
              <span className="todo-ws">
                <FolderGit2 size={11} strokeWidth={1.75} aria-hidden />
                {parent.workspace.label}
              </span>
            </Tip>
          ) : null}
        </span>
      </button>
    </div>
  );
}
