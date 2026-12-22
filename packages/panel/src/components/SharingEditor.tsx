import { useEffect, useState } from 'react';
import type { MemoryItem, SharingSpec, Tier } from '../api/types';
import { TIER_LABEL } from '../lib/access';
import { useFeedback } from './ui/feedback';
import { Button } from './ui/primitives';
import { SelectField } from './ui/select';
import { TextInput } from './ui/fields';

type Settable = SharingSpec['visibility'];

const TIERS: ReadonlyArray<{ value: Settable; label: string }> = (
  ['private', 'team', 'agent', 'restricted', 'task'] as const
).map((value) => ({ value, label: TIER_LABEL[value] }));

/** What each tier asks for; a tier shows only the inputs it reads. */
const HELP: Record<Settable, string> = {
  private: 'Only you and the agent that wrote it can read this.',
  team: 'Agents whose team memberships include one of these labels can read it.',
  agent: 'Only the agents listed here can read it, besides you.',
  restricted: 'Only the users or roles listed here can read it, besides you.',
  task: 'Anyone working the same task id can read it, besides you.',
};

const split = (s: string): string[] => [
  ...new Set(
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  ),
];
const join = (a: string[]): string => a.join(', ');

function initial(note: MemoryItem): { tier: Settable; fields: Record<Field, string> } {
  const s = note.sharing;
  const tier: Settable = s.tier === 'shared' ? 'private' : s.tier;
  return {
    tier,
    fields: {
      scopeTags: join(s.scopeTags),
      allowAgents: join(s.allowAgents),
      allowUsers: join(s.allowUsers),
      allowRoles: join(s.allowRoles),
      taskId: s.taskId ?? '',
    },
  };
}

type Field = 'scopeTags' | 'allowAgents' | 'allowUsers' | 'allowRoles' | 'taskId';

const FIELDS: Record<Settable, ReadonlyArray<{ key: Field; label: string; hint: string }>> = {
  private: [],
  team: [{ key: 'scopeTags', label: 'Team labels', hint: 'core, project-x' }],
  agent: [{ key: 'allowAgents', label: 'Agents', hint: 'agent ids, comma separated' }],
  restricted: [
    { key: 'allowUsers', label: 'Users', hint: 'user ids, comma separated' },
    { key: 'allowRoles', label: 'Roles', hint: 'admin, reviewer' },
  ],
  task: [{ key: 'taskId', label: 'Task id', hint: 'e.g. NDP-123' }],
};

/** Build the spec for the chosen tier, leaving every channel it does not use empty. */
function toSpec(tier: Settable, f: Record<Field, string>): SharingSpec {
  return {
    visibility: tier,
    scopeTags: tier === 'team' ? split(f.scopeTags) : [],
    allowAgents: tier === 'agent' ? split(f.allowAgents) : [],
    allowUsers: tier === 'restricted' ? split(f.allowUsers) : [],
    allowRoles: tier === 'restricted' ? split(f.allowRoles) : [],
    ...(tier === 'task' && f.taskId.trim() ? { taskId: f.taskId.trim() } : {}),
  };
}

/** Why the form cannot be saved yet, or undefined when it can. Mirrors the server's rules. */
function problem(spec: SharingSpec): string | undefined {
  if (spec.visibility === 'team' && spec.scopeTags.length === 0)
    return 'Add at least one team label.';
  if (spec.visibility === 'agent' && spec.allowAgents.length === 0)
    return 'Add at least one agent.';
  if (spec.visibility === 'restricted' && spec.allowUsers.length + spec.allowRoles.length === 0) {
    return 'Add at least one user or role.';
  }
  if (spec.visibility === 'task' && !spec.taskId) return 'Add a task id.';
  return undefined;
}

/** Editor for who can read one memory. Saving replaces the whole sharing state. */
export function SharingEditor(props: {
  note: MemoryItem;
  onSave: (spec: SharingSpec) => Promise<void>;
}) {
  const { note } = props;
  const { confirm } = useFeedback();
  const [state, setState] = useState(() => initial(note));
  const [busy, setBusy] = useState(false);
  // Re-sync when another note is opened or a save returns the stored state.
  useEffect(() => setState(initial(note)), [note]);

  const spec = toSpec(state.tier, state.fields);
  const blocked = problem(spec);
  const current: Tier = note.sharing.tier;
  const unchanged =
    note.sharing.explicit &&
    JSON.stringify(toSpec(initial(note).tier, initial(note).fields)) === JSON.stringify(spec);

  async function save() {
    // Opening a memory up to more readers is the act the product asks to be explicit about.
    const widens = current === 'private' && spec.visibility !== 'private';
    if (widens) {
      const ok = await confirm({
        title: `Share “${note.title}”?`,
        body: `${HELP[spec.visibility]} You can set it back to Private at any time, but anyone who has already read it keeps what they saw.`,
        confirmLabel: 'Share',
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      await props.onSave(spec);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sharing-editor">
      <SelectField
        label="Who can read this"
        value={state.tier}
        options={TIERS}
        onChange={(v) => setState((s) => ({ ...s, tier: v as Settable }))}
      />
      <p className="dim sharing-help">{HELP[state.tier]}</p>
      {FIELDS[state.tier].map((f) => (
        <div key={f.key} className="sharing-field">
          <span className="dim">{f.label}</span>
          <TextInput
            value={state.fields[f.key]}
            placeholder={f.hint}
            onChange={(e) =>
              setState((s) => ({ ...s, fields: { ...s.fields, [f.key]: e.target.value } }))
            }
          />
        </div>
      ))}
      {blocked && !unchanged ? <p className="dim-faint">{blocked}</p> : null}
      <div className="row sharing-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !!blocked || unchanged}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save sharing'}
        </Button>
      </div>
    </div>
  );
}
