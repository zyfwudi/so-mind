import type { AgentIdentity, Member, Recommendation } from '../../api/sched';

/**
 * Who a task is offered to first: the best suggestion if there is one, otherwise the person acting.
 * An empty string means nobody can be offered yet, so the choice stays open.
 */
export function defaultAssignee(
  recommendations: readonly Recommendation[],
  members: readonly Member[],
  self: string | undefined,
): string {
  const known = new Set(members.map((m) => m.user_id));
  const suggested = recommendations.find((r) => known.has(r.user_id));
  if (suggested) return suggested.user_id;
  if (self && known.has(self)) return self;
  if (members.length === 1) return members[0].user_id;
  return '';
}

/** The person acting is not yet a member, so they could not be chosen as an assignee. */
export const needsRegistering = (
  self: AgentIdentity | undefined,
  members: readonly Member[],
): boolean => !!self && !members.some((m) => m.user_id === self.userId);

/** A member as the list shows them, with the person acting marked so they are easy to find. */
export function memberLabel(m: Member, self: string | undefined): string {
  const name = m.display_name?.trim();
  const base = name && name !== m.user_id ? `${name} (${m.user_id})` : m.user_id;
  return m.user_id === self ? `${base}, you` : base;
}
