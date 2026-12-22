import { ShieldCheck, Users } from 'lucide-react';
import { useState } from 'react';
import { api } from '../../api/client';
import { type AgentIdentity, type GrantRequest, type Member, agentIdentity } from '../../api/sched';
import { useFeedback } from '../../components/ui/feedback';
import { Button, Card, EmptyState } from '../../components/ui/primitives';
import { errMsg } from '../../lib/format';
import { SchedPage, sched, useLoad, when } from './common';
import { TextInput } from '../../components/ui/fields';

function GrantRow({ grant, onChanged }: { grant: GrantRequest; onChanged: () => void }) {
  const { toast, confirm } = useFeedback();
  const [busy, setBusy] = useState(false);

  async function approve() {
    const ok = await confirm({
      title: `Let ${grant.needed_by} work with this memory?`,
      body: 'It becomes readable to anyone working this task. You can change who can read it later in Notes.',
      confirmLabel: 'Share for this task',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const task = await sched.task(grant.task_id);
      if (!task.memory_task_id) throw new Error('this task has no memory task id yet');
      // The owner changes the memory's sharing through the memory API, as themselves.
      await api.setSharing(grant.memory_id, {
        visibility: 'task',
        scopeTags: [],
        allowAgents: [],
        allowUsers: [],
        allowRoles: [],
        taskId: task.memory_task_id,
      });
      await sched.resolveGrant(grant.id, 'granted');
      toast('success', 'Shared for this task');
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function dismiss() {
    setBusy(true);
    try {
      await sched.resolveGrant(grant.id, 'dismissed');
      onChanged();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="sched-row">
      <div className="sched-row-main">
        <strong>
          {grant.needed_by} needs a memory of {grant.owner_user_id}
        </strong>
        <span className="dim">{grant.reason}</span>
        <span className="dim-faint">
          {grant.memory_id} · {when(grant.created_at)}
        </span>
      </div>
      <Button variant="primary" size="sm" disabled={busy} onClick={() => void approve()}>
        Share
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void dismiss()}>
        Dismiss
      </Button>
    </li>
  );
}

function AddMember({ onAdded }: { onAdded: () => void }) {
  const { toast } = useFeedback();
  const [userId, setUserId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [name, setName] = useState('');

  async function add() {
    try {
      await sched.addMember({
        user_id: userId.trim(),
        agent_id: agentId.trim(),
        display_name: name.trim(),
      });
      setUserId('');
      setAgentId('');
      setName('');
      onAdded();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  return (
    <form
      className="row sched-actions"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <TextInput
        aria-label="User id"
        placeholder="User id"
        value={userId}
        onChange={(e) => setUserId(e.target.value)}
      />
      <TextInput
        aria-label="Agent id"
        placeholder="Memory agent id"
        value={agentId}
        onChange={(e) => setAgentId(e.target.value)}
      />
      <TextInput
        aria-label="Display name"
        placeholder="Name (optional)"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <Button
        type="submit"
        variant="primary"
        size="sm"
        disabled={!userId.trim() || !agentId.trim()}
      >
        Add
      </Button>
    </form>
  );
}

/** Registers the memory agent's own person, so member ids match what the agent's ACL knows. */
function AddSelf({ members, onAdded }: { members: Member[]; onAdded: () => void }) {
  const { toast } = useFeedback();
  const [busy, setBusy] = useState(false);
  const me = useLoad(agentIdentity);
  const id = me.data;
  if (!id || members.some((m) => m.user_id === id.userId)) return null;

  async function add(who: AgentIdentity) {
    setBusy(true);
    try {
      await sched.addMember({ user_id: who.userId, agent_id: who.agentId, display_name: 'Me' });
      onAdded();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="row sched-actions">
      <span className="dim">
        You are {id.userId} on agent {id.agentId}, not yet a member.
      </span>
      <Button variant="primary" size="sm" disabled={busy} onClick={() => void add(id)}>
        Add me
      </Button>
    </div>
  );
}

export function Members() {
  const { toast, confirm } = useFeedback();
  const load = useLoad(async () => {
    const [members, grants] = await Promise.all([sched.members(), sched.grants()]);
    return { members: members.items, grants: grants.items };
  });
  const members = load.data?.members ?? [];
  const grants = load.data?.grants ?? [];

  async function remove(userId: string) {
    const ok = await confirm({
      title: `Remove ${userId}?`,
      body: 'They stop being suggested. Tasks already assigned to them are not changed.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    try {
      await sched.removeMember(userId);
      load.reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  return (
    <SchedPage
      title="People"
      subtitle="Who tasks can go to, and memory their owners are asked to share."
      load={load}
    >
      <Card title="Members">
        <AddSelf members={members} onAdded={load.reload} />
        <AddMember onAdded={load.reload} />
        {members.length === 0 ? (
          <EmptyState
            icon={Users}
            title="No members yet"
            hint="Add the people tasks can be assigned to, with the memory agent id that stands for each."
          />
        ) : (
          <ul className="sched-list">
            {members.map((m) => (
              <li key={m.user_id} className="sched-row">
                <div className="sched-row-main">
                  <strong>{m.display_name || m.user_id}</strong>
                  <span className="dim">
                    {m.user_id} · {m.agent_id}
                  </span>
                </div>
                <span />
                <Button size="sm" variant="ghost" onClick={() => void remove(m.user_id)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Share requests">
        {grants.length === 0 ? (
          <EmptyState
            icon={ShieldCheck}
            title="Nothing waiting"
            hint="When a task needs a memory its assignee cannot read, the owner is asked here. Only the owner can share it."
          />
        ) : (
          <ul className="sched-list">
            {grants.map((g) => (
              <GrantRow key={g.id} grant={g} onChanged={load.reload} />
            ))}
          </ul>
        )}
      </Card>
    </SchedPage>
  );
}
