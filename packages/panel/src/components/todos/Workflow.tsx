import { useCallback, useEffect, useMemo, useState } from 'react';
import { type Executor, type Task, type Todo, type TodoParent, sched } from '../../api/sched';
import { type FlowTask, flowItems } from '../../lib/sched/flow';
import { TaskFlow } from './TaskFlow';

/**
 * The workflow chart of one collection. The collection holds tasks that belong to other people
 * too, so it asks the scheduler for all of them; the ones assigned to you carry your attempts.
 */
export function Workflow(props: {
  parent: TodoParent;
  /** A task that belongs to no collection: there is nothing to ask the server for, only your own task. */
  standalone?: boolean;
  /** The collection is open and yours, so tasks can be added from the chart. */
  canAdd?: boolean;
  /** Your todos in this collection, which know their attempts and whether memory was pulled. */
  mine: readonly Todo[];
  selected: string | undefined;
  executors: readonly Executor[];
  projects: readonly { key: string; label: string }[];
  /** Changes whenever the page reloaded, so the tasks are asked for again. */
  version: unknown;
  onSelect: (id: string) => void;
  onChanged: () => void;
}) {
  const [all, setAll] = useState<Task[] | undefined>();
  const load = useCallback(async () => {
    if (props.standalone) return;
    try {
      setAll((await sched.tasks({ parent: props.parent.id })).items);
    } catch {
      setAll(undefined); // the page already says when the scheduler is down; fall back to your own tasks
    }
  }, [props.parent.id, props.standalone]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the signal to ask again
  useEffect(() => {
    void load();
  }, [load, props.version]);

  const items = useMemo<FlowTask[]>(
    () =>
      flowItems(
        all,
        props.mine.map((t) => ({
          task: t.task,
          pulled: !!t.assignment.pulled_at,
          last: t.last_attempt,
        })),
      ),
    [all, props.mine],
  );

  return (
    <TaskFlow
      collectionId={props.parent.id}
      title={props.parent.title}
      workspace={props.parent.workspace}
      items={items}
      executors={props.executors}
      projects={props.projects}
      selected={props.selected}
      canAdd={props.canAdd === true && props.standalone !== true}
      onOpen={props.onSelect}
      onChanged={props.onChanged}
    />
  );
}
