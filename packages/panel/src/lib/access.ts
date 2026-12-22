import type { Tier, WriteAction } from '../api/types';

/** Short labels for the five-level model plus the untagged legacy tier. */
export const TIER_LABEL: Record<Tier, string> = {
  private: 'Private',
  team: 'Team',
  agent: 'Agents',
  restricted: 'Restricted',
  task: 'Task',
  shared: 'Everyone',
};

export const ACTION_LABEL: Record<WriteAction, string> = {
  'write-team-tag': 'Share into a team',
  'set-visibility': 'Change visibility',
  'edit-restricted': 'Edit an allow-list',
  delete: 'Delete',
  'manage-members': 'Manage members',
};

/** `user:abc` → `User abc`. Unknown shapes are shown as they are. */
export function principalLabel(p: string): string {
  if (p === '*') return 'Everyone';
  const i = p.indexOf(':');
  if (i < 0) return p;
  const kind = p.slice(0, i);
  const name = p.slice(i + 1);
  const head = kind.charAt(0).toUpperCase() + kind.slice(1);
  return `${head} ${name}`;
}

/** A capability cell of the role matrix. */
export function capabilityLabel(cap: boolean | 'own'): string {
  if (cap === 'own') return 'Own only';
  return cap ? 'Yes' : 'No';
}
