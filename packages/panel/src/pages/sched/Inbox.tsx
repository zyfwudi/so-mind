import { Inbox as InboxIcon, Send } from 'lucide-react';
import { useCallback, useState } from 'react';
import { type Member, type Task, actingUser, agentIdentity } from '../../api/sched';
import { type AnalysisChoice, AnalysisChoiceFields } from '../../components/sched/AnalysisChoice';
import { RequirementCard, runChoice } from '../../components/sched/RequirementCard';
import { useFeedback } from '../../components/ui/feedback';
import { Badge, Button, Card, EmptyState } from '../../components/ui/primitives';
import { SelectField } from '../../components/ui/select';
import { defaultAssignee, memberLabel, needsRegistering } from '../../lib/sched/assignee';
import { errMsg } from '../../lib/format';
import { SchedPage, StatusBadge, sched, useLoad } from './common';
import { TextArea } from '../../components/ui/fields';
import { Tip } from '../../components/ui/tip';

function TaskCard({
  task,
  members,
  self,
  onChanged,
}: {
  task: Task;
  members: Member[];
  self: string | undefined;
  onChanged: () => void;
}) {
  const { toast, confirm } = useFeedback();
  const top = task.recommendations[0];
  // Offered to the best suggestion, else to you. The list loads after the card, so a late default still lands.
  const [picked, setPicked] = useState<string>();
  const assignee = picked ?? defaultAssignee(task.recommendations, members, self);
  const setAssignee = setPicked;
  const [busy, setBusy] = useState(false);
  const note = task.metadata.recommendation_note;

  async function run(fn: () => Promise<unknown>, done: string) {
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

  async function reject() {
    const ok = await confirm({
      title: 'Reject this task?',
      body: 'It will not be assigned to anyone.',
      confirmLabel: 'Reject',
      danger: true,
    });
    if (ok) await run(() => sched.reject(task.id, 'rejected from the inbox'), 'Rejected');
  }

  return (
    <Card className="sched-task">
      <div className="sched-task-head">
        <h3>{task.title}</h3>
        <StatusBadge status={task.status} />
      </div>
      <p className="dim sched-desc">{task.description}</p>
      {task.metadata.degraded === true ? (
        <p className="dim-faint" role="status">
          Not split: {task.reason}
        </p>
      ) : null}

      <div className="sched-rec">
        <span className="dim">Suggested</span>
        {task.recommendations.length === 0 ? (
          <span className="dim-faint">{typeof note === 'string' ? note : 'no suggestion'}</span>
        ) : (
          task.recommendations.map((r) => (
            <Tip key={r.user_id} tip={r.reason}>
              <button
                type="button"
                className={r.user_id === assignee ? 'sched-pick on' : 'sched-pick'}
                onClick={() => setAssignee(r.user_id)}
              >
                {r.user_id} <Badge>{Math.round(r.confidence * 100)}%</Badge>
              </button>
            </Tip>
          ))
        )}
      </div>
      {top ? <p className="dim sched-why">{top.reason}</p> : null}

      <div className="row sched-actions">
        <SelectField
          label="Assignee"
          value={assignee}
          placeholder="Choose assignee…"
          width={240}
          options={members.map((m) => ({ value: m.user_id, label: memberLabel(m, self) }))}
          onChange={setAssignee}
        />
        <Button
          variant="primary"
          size="sm"
          disabled={!assignee || busy}
          onClick={() =>
            void run(() => sched.confirm(task.id, assignee), `Assigned to ${assignee}`)
          }
        >
          Confirm
        </Button>
        <Button variant="danger" size="sm" disabled={busy} onClick={() => void reject()}>
          Reject
        </Button>
      </div>
    </Card>
  );
}

export function Inbox() {
  const { toast } = useFeedback();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [choice, setChoice] = useState<AnalysisChoice | null>(null);
  const pick = useCallback((c: AnalysisChoice | null) => setChoice(c), []);
  const load = useLoad(async () => {
    const [tasks, members, who, intakes, options] = await Promise.all([
      sched.tasks({ status: 'pending_confirm' }),
      sched.members(),
      actingUser(),
      sched.pendingIntakes(),
      sched.analysisOptions(),
    ]);
    let list = members.items;
    // The person using the panel must be choosable. Register them once, from the identity the memory
    // agent already knows, and only when they are acting as that identity.
    const identity = await agentIdentity().catch(() => undefined);
    if (identity && who === identity.userId && needsRegistering(identity, list)) {
      await sched
        .addMember({ user_id: identity.userId, agent_id: identity.agentId, display_name: 'Me' })
        .then((m) => {
          list = [...list, m];
        })
        .catch(() => undefined);
    }
    return {
      tasks: tasks.items,
      members: list,
      self: who || undefined,
      intakes: intakes.items,
      options,
    };
  });

  async function submit() {
    if (!text.trim() || !choice) return;
    setSending(true);
    try {
      const { intake } = await sched.submit(text.trim());
      // The requirement is kept even when the chosen way fails: it then waits below with the reason.
      const res = await runChoice(intake.id, choice).catch((e) => {
        toast('error', errMsg(e));
        return undefined;
      });
      if (res && 'tasks' in res) {
        toast(
          'success',
          res.needs_split ? `Split into ${res.tasks.length - 1} tasks` : 'Added as one task',
        );
      } else if (res) {
        toast(
          'success',
          res.status === 'running' ? 'Added. It is being worked out below.' : 'Added and analysed.',
        );
      }
      setText('');
      load.reload();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setSending(false);
    }
  }

  async function submitEvent() {
    if (!text.trim()) return;
    setSending(true);
    try {
      await sched.submit(text.trim(), true);
      toast('success', 'Queued for the local event flow. Planning waits until the service is enabled.');
      setText('');
      load.reload();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setSending(false);
    }
  }

  // A container only groups subtasks; the work to confirm is on its children.
  const tasks = (load.data?.tasks ?? []).filter((t) => !t.metadata.container);
  const intakes = load.data?.intakes ?? [];
  const options = load.data?.options;

  return (
    <SchedPage
      title="Inbox"
      subtitle="New requirements: plan them with the team, then confirm who does each task."
      load={load}
    >
      <Card title="New requirement">
        <TextArea
          aria-label="Requirement"
          rows={3}
          placeholder="Describe the requirement…"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {options ? <AnalysisChoiceFields options={options} allowSkip onChange={pick} /> : null}
        <div className="row sched-actions">
          <Button size="sm" disabled={!text.trim() || sending} onClick={() => void submitEvent()}>
            Queue automatic planning
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={Send}
            disabled={!text.trim() || !choice || sending}
            onClick={() => void submit()}
          >
            {choice?.mode === 'skip'
              ? 'Submit and split'
              : choice?.mode === 'plan'
                ? 'Submit and plan'
                : 'Submit and analyse'}
          </Button>
        </div>
      </Card>

      {intakes.length > 0 && options ? (
        <section className="sched-section" aria-label="Requirements to analyse">
          <h2 className="sched-section-title">
            To analyse <Badge>{intakes.length}</Badge>
          </h2>
          <div className="stack">
            {intakes.map((i) => (
              <RequirementCard key={i.id} intake={i} options={options} onChanged={load.reload} />
            ))}
          </div>
        </section>
      ) : null}

      {tasks.length === 0 && intakes.length === 0 ? (
        <EmptyState
          icon={InboxIcon}
          title="Nothing to confirm"
          hint="Submitted requirements show up here until they are split into tasks."
        />
      ) : tasks.length === 0 ? null : (
        <section className="sched-section" aria-label="Tasks to confirm">
          <h2 className="sched-section-title">
            To confirm <Badge>{tasks.length}</Badge>
          </h2>
          <div className="stack">
            {tasks.map((t) => (
              <TaskCard
                key={t.id}
                task={t}
                members={load.data?.members ?? []}
                self={load.data?.self}
                onChanged={load.reload}
              />
            ))}
          </div>
        </section>
      )}
    </SchedPage>
  );
}
