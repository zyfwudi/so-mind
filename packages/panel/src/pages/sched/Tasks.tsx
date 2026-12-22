import { ListChecks } from 'lucide-react';
import { useState } from 'react';
import type { Task, TaskStatus } from '../../api/sched';
import { useFeedback } from '../../components/ui/feedback';
import { Button, Card, EmptyState, Segmented } from '../../components/ui/primitives';
import { errMsg } from '../../lib/format';
import { SchedPage, StatusBadge, sched, useLoad, when } from './common';

type Filter = 'all' | TaskStatus;
const OPEN: TaskStatus[] = ['pending_confirm', 'assigned', 'claimed', 'running'];

function Row({ task, depth, onChanged }: { task: Task; depth: number; onChanged: () => void }) {
  const { toast, confirm } = useFeedback();
  const live = OPEN.includes(task.status);

  async function cancel() {
    const ok = await confirm({
      title: 'Cancel this task?',
      body: 'It leaves the assignee’s todos. This cannot be undone.',
      confirmLabel: 'Cancel task',
      danger: true,
    });
    if (!ok) return;
    try {
      await sched.cancel(task.id, 'cancelled from the task list');
      toast('success', 'Cancelled');
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  return (
    <li className="sched-row" style={{ paddingLeft: `${depth * 20}px` }}>
      <div className="sched-row-main">
        <strong>{task.title}</strong>
        <span className="dim">
          {task.assigned_user_id ? `→ ${task.assigned_user_id} · ` : ''}
          {when(task.updated_at)}
        </span>
        <span className="dim-faint">{task.reason}</span>
      </div>
      <StatusBadge status={task.status} />
      {live && !task.metadata.container ? (
        <Button size="sm" variant="ghost" onClick={() => void cancel()}>
          Cancel
        </Button>
      ) : (
        <span />
      )}
    </li>
  );
}

export function Tasks() {
  const [filter, setFilter] = useState<Filter>('all');
  const load = useLoad(() => sched.tasks());
  const all = load.data?.items ?? [];

  // Show each parent followed by its children; a filter matches on the task itself.
  const byParent = new Map<string | null, Task[]>();
  for (const t of all)
    byParent.set(t.parent_task_id, [...(byParent.get(t.parent_task_id) ?? []), t]);
  const rows: { task: Task; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const t of byParent.get(parent) ?? []) {
      if (filter === 'all' || t.status === filter) rows.push({ task: t, depth });
      walk(t.id, depth + 1);
    }
  };
  walk(null, 0);

  return (
    <SchedPage
      title="Tasks"
      subtitle="Every task and what state it is in, with the reason."
      load={load}
    >
      <div className="sched-filter">
        <Segmented<Filter>
          label="Filter by status"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'pending_confirm', label: 'To confirm' },
            { value: 'assigned', label: 'Assigned' },
            { value: 'claimed', label: 'Claimed' },
            { value: 'done', label: 'Done' },
          ]}
        />
      </div>
      {rows.length === 0 ? (
        <EmptyState icon={ListChecks} title="No tasks" hint="Submit a requirement in the Inbox." />
      ) : (
        <Card>
          <ul className="sched-list">
            {rows.map(({ task, depth }) => (
              <Row key={task.id} task={task} depth={depth} onChanged={load.reload} />
            ))}
          </ul>
        </Card>
      )}
    </SchedPage>
  );
}
