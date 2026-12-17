/**
 * ACL — pure, IO-free access decisions for the agent facade.
 *
 * This module is the decision home of the ACL classification model: the
 * five orthogonal axes collapse, at decision time, into two pure functions —
 * `decideRead` (visibility, the read side) and `authorizeWrite` (role matrix,
 * the write side). Both return an explainable {@link AclDecision} carrying the
 * rule that fired and a human-readable reason, mirroring the recall-side
 * `RetrievalExplain` and the explainable forget sweep (the moat).
 *
 * Deliberately kernel-free and store-free: `@so-memory/mem` never sees these
 * types. `agent-memory.ts` projects each memory into {@link MemoryAcl} and each
 * caller into {@link AclContext}, then asks this module. Keeping it a pure
 * function of two plain records is what makes it unit-testable in isolation and
 * reusable by the future workspace/proxy layers.
 */

/**
 * Read-side visibility (axis ② in the总纲). Absent → derived from the presence
 * of `scopeTags` / `allow*`, so pre-ACL memories behave exactly as before.
 *
 * `task` is the narrowest tier: visible only while the caller is working the
 * same `taskId`. It is a GRANT channel, not the runtime `scope` narrowing — the
 * two differ in direction. Session/task narrowing (axis ③, `scope: 'session'`)
 * *subtracts* from what visibility already granted; `visibility: 'task'`
 * *grants* read to anyone on that task, including across agentId boundaries —
 * which is the whole point for multi-agent fan-out on one ticket.
 */
export type Visibility = 'private' | 'team' | 'agent' | 'restricted' | 'task';

/** Write-side role within a team (axis ③). Ordered loosely most→least power. */
export type Role = 'owner' | 'admin' | 'member' | 'reviewer';

/** Runtime recall scope, forwarded from the caller (not stored on a memory). */
export type AclScope = 'agent' | 'session' | 'none';

/**
 * The rule that decided an access — the "why" behind allow/deny. Read-side
 * grants: `owner` / `shared` / `team` / `agent` / `restricted` / `task`;
 * short-circuits: `scope-none`; denials: `no-grant` / `session-narrow` /
 * `private-strict` / `task-strict`. Write-side: `single-machine` /
 * `role-<role>` / `role-denied`.
 */
export type AclRule =
  | 'scope-none'
  | 'owner'
  | 'shared'
  | 'team'
  | 'agent'
  | 'restricted'
  | 'task'
  | 'no-grant'
  | 'session-narrow'
  | 'private-strict'
  | 'task-strict'
  | 'single-machine'
  | 'role-owner'
  | 'role-admin'
  | 'role-member'
  | 'role-reviewer'
  | 'role-denied';

/**
 * An explainable access decision. `allowed` is the verdict; `rule` + `reason`
 * are why. Every call site that today returns a bare boolean can surface this
 * instead, keeping ACL as auditable as recall and forget.
 */
export interface AclDecision {
  allowed: boolean;
  rule: AclRule;
  /** Human-readable, e.g. "owned by me" or "restricted: userId ∈ allowUsers". */
  reason: string;
}

/**
 * The ACL-relevant projection of one memory (a subset of `UnifiedMemory`). All
 * fields optional: a memory with none set is treated as untagged/shared, the
 * pre-ACL default.
 */
export interface MemoryAcl {
  /** Owning agent instance (axis ① Agent). Undefined → untagged shared. */
  ownerAgentId?: string;
  /** Owning user/person (axis ① User) — survives machine/dir changes. */
  ownerUserId?: string;
  /** Explicit visibility; absent → inferred from the tag/allow fields. */
  visibility?: Visibility;
  /** `team` channel: membership labels this memory is shared into. */
  scopeTags?: string[];
  /** `agent` channel: agent instances this memory is directed to (Loadout). */
  allowAgents?: string[];
  /** `restricted` channel: exact user whitelist. */
  allowUsers?: string[];
  /** `restricted` channel: exact role whitelist. */
  allowRoles?: string[];
  /**
   * `task` channel: the unit of work this memory belongs to. Read by the `task`
   * visibility grant, so a memory scoped to a ticket is readable by every agent
   * working it. Independent of `sessionId`: a task spans sessions (and agents),
   * a session is one conversation.
   */
  taskId?: string;
  /** Session binding, for `scope: 'session'` narrowing. */
  sessionId?: string;
}

/** The ACL-relevant projection of the calling agent. */
export interface AclContext {
  /** This instance's agentId (axis ① Agent). */
  agentId: string;
  /** The person behind this instance (axis ① User). Defaults to agentId. */
  userId?: string;
  /** Roles this user holds across their teams (axis ③), for restricted/write. */
  roles?: string[];
  /** Membership labels this agent can see (axis ② team channel). */
  memberships?: ReadonlySet<string> | readonly string[];
  /** Runtime recall scope. */
  scope: AclScope;
  /** Session to narrow to when `scope === 'session'`. */
  sessionId?: string;
  /**
   * The task the caller is currently working. Required for a `visibility: 'task'`
   * memory to be readable — absent → no task grant can fire.
   */
  taskId?: string;
}

/** True only when no ownership or sharing field is set at all. */
export function isUntagged(m: MemoryAcl): boolean {
  const empty = (a: readonly unknown[] | undefined): boolean => !a || a.length === 0;
  return (
    m.ownerAgentId === undefined &&
    m.ownerUserId === undefined &&
    m.visibility === undefined &&
    m.taskId === undefined &&
    empty(m.scopeTags) &&
    empty(m.allowAgents) &&
    empty(m.allowUsers) &&
    empty(m.allowRoles)
  );
}

function toSet(v: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> {
  if (!v) return EMPTY_SET;
  return v instanceof Set ? v : new Set(v);
}

const EMPTY_SET: ReadonlySet<string> = new Set();

/** Wildcard label carried by untagged (shared) memories and by every caller. */
export const PRINCIPAL_ANY = '*';

/**
 * The labels under which a memory can possibly be read — the document half of a
 * storage-level pre-filter (see `PRINCIPALS_METADATA_KEY` in the kernel).
 *
 * Contract with {@link decideRead}: for any caller whose scope is not `none`,
 * `decideRead(m, ctx).allowed` implies `principalsOf(m)` intersects
 * `callerPrincipals(ctx)`. The pre-filter may admit more than `decideRead`
 * (session narrowing is not modelled) but never less. The branches below mirror
 * {@link baseGrant} one-to-one, including its two strict tiers, so a `private`
 * memory emits only its owners and does not leak through its team tags.
 *
 * An empty result is meaningful: a memory nobody can read (e.g. `private` with
 * no owner). It is distinct from an absent `principals` key, which means legacy.
 */
export function principalsOf(m: MemoryAcl): string[] {
  const out = new Set<string>();
  if (m.ownerAgentId !== undefined) out.add(`agent:${m.ownerAgentId}`);
  if (m.ownerUserId !== undefined) out.add(`user:${m.ownerUserId}`);

  if (m.visibility === 'private') return [...out];
  if (m.visibility === 'task') {
    if (m.taskId) out.add(`task:${m.taskId}`);
    return [...out];
  }
  if (isUntagged(m)) return [PRINCIPAL_ANY];

  for (const t of m.scopeTags ?? []) out.add(`team:${t}`);
  for (const a of m.allowAgents ?? []) out.add(`agent:${a}`);
  if (m.taskId) out.add(`task:${m.taskId}`);
  for (const u of m.allowUsers ?? []) out.add(`user:${u}`);
  for (const r of m.allowRoles ?? []) out.add(`role:${r}`);
  return [...out];
}

/**
 * The query half of the pre-filter: every label the caller can present.
 * `undefined` means do not pre-filter — `scope: 'none'` disables isolation, so
 * nothing may be dropped on the caller's behalf.
 */
export function callerPrincipals(ctx: AclContext): string[] | undefined {
  if (ctx.scope === 'none') return undefined;
  const out = new Set<string>([
    PRINCIPAL_ANY,
    `agent:${ctx.agentId}`,
    `user:${ctx.userId ?? ctx.agentId}`,
  ]);
  for (const t of toSet(ctx.memberships)) out.add(`team:${t}`);
  for (const r of ctx.roles ?? []) out.add(`role:${r}`);
  if (ctx.taskId) out.add(`task:${ctx.taskId}`);
  return [...out];
}

function overlaps(tags: string[] | undefined, against: ReadonlySet<string>): boolean {
  if (!tags || tags.length === 0 || against.size === 0) return false;
  return tags.some((t) => against.has(t));
}

/**
 * Decide whether the caller may READ (recall) a memory — the additive OR chain
 * of §3.4, evaluated for explainability so the FIRST matching grant is the one
 * reported. A session-scope mismatch vetoes an otherwise-granted memory
 * (`session-narrow`), matching the pre-ACL ordering: grant first, then narrow.
 *
 * Compatibility: with no `userId`/`roles`/`taskId` on the context and no
 * `visibility`/`allow*`/`taskId` on the memory, only the `owner` / `shared` /
 * `team` branches can fire — byte-for-byte the old `passesScope` behavior. The
 * new branches are pure additive widening; they never expose an unmarked
 * private memory. The `task` channel in particular requires a taskId on BOTH
 * sides, so it cannot fire for untagged memories or task-unaware callers.
 */
export function decideRead(m: MemoryAcl, ctx: AclContext): AclDecision {
  if (ctx.scope === 'none') {
    return { allowed: true, rule: 'scope-none', reason: 'isolation disabled (scope=none)' };
  }

  const grant = baseGrant(m, ctx);
  if (!grant) return denial(m);

  // Session narrowing sits on top of ANY grant: a memory bound to another
  // session is invisible under session scope even if visibility would allow it.
  if (ctx.scope === 'session' && ctx.sessionId) {
    if (m.sessionId !== undefined && m.sessionId !== ctx.sessionId) {
      return {
        allowed: false,
        rule: 'session-narrow',
        reason: `bound to session "${m.sessionId}", not "${ctx.sessionId}"`,
      };
    }
  }

  return { allowed: true, rule: grant.rule, reason: grant.reason };
}

/**
 * The denial, phrased by which strict tier (if any) blocked the read. `private`
 * and `task` are the two tiers that stop the OR chain early, so they get their
 * own rule rather than the generic `no-grant` — otherwise the UI could not tell
 * "nobody shared this with you" from "you're not on this task".
 */
function denial(m: MemoryAcl): AclDecision {
  if (m.visibility === 'private') {
    return { allowed: false, rule: 'private-strict', reason: 'private: visible to owner only' };
  }
  if (m.visibility === 'task') {
    return {
      allowed: false,
      rule: 'task-strict',
      reason: m.taskId
        ? `task-scoped: visible only while working task "${m.taskId}"`
        : 'task-scoped but no taskId set — unreachable',
    };
  }
  return { allowed: false, rule: 'no-grant', reason: 'no matching visibility grant' };
}

/**
 * The visibility grant, independent of session narrowing. Returns the first
 * rule that grants read, or null if none does. Order = specificity: owner →
 * (strict tiers: private / task) → shared → team → agent → task → restricted.
 *
 * `task` appears twice on purpose: as a STRICT tier when `visibility: 'task'`
 * is explicit (grants only to the same task, blocks every other channel), and
 * as an ADDITIVE channel when a memory merely carries a `taskId` (co-workers on
 * that task gain read on top of whatever else already granted).
 */
function baseGrant(m: MemoryAcl, ctx: AclContext): { rule: AclRule; reason: string } | null {
  const callerUserId = ctx.userId ?? ctx.agentId;

  // Owner always sees own memory — by instance identity OR person identity, so
  // it survives a machine/dir change once userId is wired.
  if (m.ownerAgentId !== undefined && m.ownerAgentId === ctx.agentId) {
    return { rule: 'owner', reason: 'owned by me (agentId)' };
  }
  if (m.ownerUserId !== undefined && m.ownerUserId === callerUserId) {
    return { rule: 'owner', reason: 'owned by me (userId)' };
  }

  // Explicit private stops here: no team/agent/restricted leak past the owner
  // check. This is what makes `private` strict — not even an admin gets in.
  if (m.visibility === 'private') return null;

  // Explicit `task` tier is strict the same way: it grants to co-workers on the
  // same task and to nobody else. Returning null (rather than falling through)
  // is what keeps a ticket-scoped memory out of the team channel even when it
  // also carries a scopeTag.
  if (m.visibility === 'task') {
    return taskGrant(m, ctx);
  }

  // Untagged memory = truly shared, visible to everyone. Untagged means EVERY
  // ACL field is empty: a memory that names an owner user, a whitelist, tags or
  // a task has expressed an access intent, even without an `ownerAgentId`, and
  // must not fall into the everyone bucket. (Writes always stamp `agentId`, so
  // stored data is unaffected; this guards hand-built and imported records.)
  if (isUntagged(m)) {
    return { rule: 'shared', reason: 'untagged shared memory' };
  }

  // team channel: a scopeTag intersects my memberships.
  if (overlaps(m.scopeTags, toSet(ctx.memberships))) {
    return { rule: 'team', reason: 'scopeTag ∈ memberships' };
  }

  // agent channel: directed to this instance (Loadout).
  if (m.allowAgents && m.allowAgents.includes(ctx.agentId)) {
    return { rule: 'agent', reason: 'agentId ∈ allowAgents' };
  }

  // task channel: same unit of work. Additive like `agent`/`restricted`, so a
  // memory that merely carries a taskId (no explicit `visibility: 'task'`) is
  // reachable by co-workers on that task without being locked to it.
  const byTask = taskGrant(m, ctx);
  if (byTask) return byTask;

  // restricted channel: exact user or role whitelist.
  if (m.allowUsers && m.allowUsers.includes(callerUserId)) {
    return { rule: 'restricted', reason: 'userId ∈ allowUsers' };
  }
  if (overlaps(m.allowRoles, toSet(ctx.roles))) {
    return { rule: 'restricted', reason: 'role ∈ allowRoles' };
  }

  return null;
}

/**
 * The `task` grant: the caller is working the same unit of work. Both sides must
 * carry a taskId — an absent `ctx.taskId` must never match an absent `m.taskId`,
 * or every untagged memory would leak through this channel.
 */
function taskGrant(m: MemoryAcl, ctx: AclContext): { rule: AclRule; reason: string } | null {
  if (!m.taskId || !ctx.taskId) return null;
  if (m.taskId !== ctx.taskId) return null;
  return { rule: 'task', reason: `same task "${m.taskId}"` };
}

/** A tier a memory can be read under; `shared` is the untagged pre-ACL default. */
export type EffectiveVisibility = Visibility | 'shared';

/**
 * The tier a memory is effectively in, for display. An explicit `visibility`
 * wins; otherwise it is inferred in the same channel order as {@link baseGrant}.
 * A memory that names several channels is shown under the first; its full reader
 * list is {@link principalsOf}.
 */
export function effectiveVisibility(m: MemoryAcl): EffectiveVisibility {
  if (m.visibility) return m.visibility;
  if (isUntagged(m)) return 'shared';
  const has = (a: readonly unknown[] | undefined): boolean => !!a && a.length > 0;
  if (has(m.scopeTags)) return 'team';
  if (has(m.allowAgents)) return 'agent';
  if (m.taskId) return 'task';
  if (has(m.allowUsers) || has(m.allowRoles)) return 'restricted';
  // Only owner fields are set: nobody but the owner can read it.
  return 'private';
}

/** Who can read one memory, in the shape the panel shows. */
export interface MemorySharing {
  tier: EffectiveVisibility;
  /** False when `tier` was inferred rather than set on the memory. */
  explicit: boolean;
  /** Every label that can read it (`user:`, `agent:`, `team:`, `role:`, `task:`, or `*`). */
  principals: string[];
  scopeTags: string[];
  allowAgents: string[];
  allowUsers: string[];
  allowRoles: string[];
  taskId?: string;
}

/** What each tier means, served to the panel so the wording has one source. */
export const VISIBILITY_TIERS: ReadonlyArray<{ id: EffectiveVisibility; summary: string }> = [
  { id: 'private', summary: 'Only the owner (this person, or the agent that wrote it).' },
  { id: 'team', summary: 'Agents whose memberships include one of the memory’s team labels.' },
  { id: 'agent', summary: 'Only the agents named on the memory.' },
  { id: 'restricted', summary: 'Only the users or roles named on the memory.' },
  { id: 'task', summary: 'Anyone working the same task id.' },
  { id: 'shared', summary: 'Untagged legacy memory: everyone can read it.' },
];

/**
 * The full sharing state a memory can be set to. It replaces the stored state as a
 * whole: a channel that is not listed is cleared, so what the panel shows is
 * exactly what is stored.
 */
export interface SharingSpec {
  visibility: Visibility;
  scopeTags: string[];
  allowAgents: string[];
  allowUsers: string[];
  allowRoles: string[];
  taskId?: string;
}

const SETTABLE = new Set<string>(['private', 'team', 'agent', 'restricted', 'task']);
export const MAX_SHARING_LABELS = 50;
export const MAX_SHARING_LABEL_LENGTH = 128;

/**
 * Validate and normalise a requested sharing state (trim, drop empties, dedupe).
 * Pure, so the HTTP shell and the facade apply one rule set. Each tier needs its
 * own channel, otherwise nobody but the owner could read it while it looks shared;
 * `private` and `task` are strict tiers that ignore every other channel, so they
 * refuse them rather than store labels that do nothing.
 */
export function normalizeSharing(input: {
  visibility: unknown;
  scopeTags?: unknown;
  allowAgents?: unknown;
  allowUsers?: unknown;
  allowRoles?: unknown;
  taskId?: unknown;
}): { ok: true; spec: SharingSpec } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (typeof input.visibility !== 'string' || !SETTABLE.has(input.visibility)) {
    return fail(`visibility must be one of ${[...SETTABLE].join(', ')}`);
  }
  const lists: Record<'scopeTags' | 'allowAgents' | 'allowUsers' | 'allowRoles', string[]> = {
    scopeTags: [],
    allowAgents: [],
    allowUsers: [],
    allowRoles: [],
  };
  for (const key of Object.keys(lists) as Array<keyof typeof lists>) {
    const raw = input[key];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
      return fail(`${key} must be an array of strings`);
    }
    const clean = [...new Set(raw.map((x: string) => x.trim()).filter(Boolean))];
    if (clean.length > MAX_SHARING_LABELS) return fail(`${key} has more than ${MAX_SHARING_LABELS} entries`);
    if (clean.some((x) => x.length > MAX_SHARING_LABEL_LENGTH)) {
      return fail(`${key} entries must be at most ${MAX_SHARING_LABEL_LENGTH} characters`);
    }
    lists[key] = clean;
  }
  let taskId: string | undefined;
  if (input.taskId !== undefined && input.taskId !== null && input.taskId !== '') {
    if (typeof input.taskId !== 'string') return fail('taskId must be a string');
    taskId = input.taskId.trim() || undefined;
    if (taskId && taskId.length > MAX_SHARING_LABEL_LENGTH) return fail('taskId is too long');
  }

  const v = input.visibility as Visibility;
  const hasOther = (...keys: Array<keyof typeof lists>) => keys.some((k) => lists[k].length > 0);
  if (v === 'private' && (hasOther('scopeTags', 'allowAgents', 'allowUsers', 'allowRoles') || taskId)) {
    return fail('private memory cannot carry sharing labels');
  }
  if (v === 'task') {
    if (!taskId) return fail('task visibility needs a taskId');
    if (hasOther('scopeTags', 'allowAgents', 'allowUsers', 'allowRoles')) {
      return fail('task visibility uses only the taskId');
    }
  }
  if (v === 'team' && lists.scopeTags.length === 0) return fail('team visibility needs at least one team label');
  if (v === 'agent' && lists.allowAgents.length === 0) return fail('agent visibility needs at least one agent');
  if (v === 'restricted' && !hasOther('allowUsers', 'allowRoles')) {
    return fail('restricted visibility needs at least one user or role');
  }
  return { ok: true, spec: { visibility: v, ...lists, ...(taskId ? { taskId } : {}) } };
}

/** The role-matrix actions a change to this sharing state needs. */
export function sharingWriteActions(spec: SharingSpec): WriteAction[] {
  const actions: WriteAction[] = ['set-visibility'];
  if (spec.visibility !== 'private') actions.push('write-team-tag');
  if (spec.allowUsers.length > 0 || spec.allowRoles.length > 0) actions.push('edit-restricted');
  return actions;
}

/** True when the stored sharing already equals `spec`, so a write would change nothing. */
export function sameSharing(current: MemorySharing, spec: SharingSpec): boolean {
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
  return (
    current.explicit &&
    current.tier === spec.visibility &&
    same(current.scopeTags, spec.scopeTags) &&
    same(current.allowAgents, spec.allowAgents) &&
    same(current.allowUsers, spec.allowUsers) &&
    same(current.allowRoles, spec.allowRoles) &&
    (current.taskId ?? '') === (spec.taskId ?? '')
  );
}

// --------------------------------------------------------------------------
// Write side — role capability matrix (§4) + authorizeWrite interface (§8)
// --------------------------------------------------------------------------

/** A write-side action gated by the role matrix. */
export type WriteAction =
  | 'write-team-tag' // tag a memory `team:*` / share into a scope
  | 'set-visibility' // change a memory's visibility
  | 'edit-restricted' // change a restricted allow-list
  | 'delete' // delete a memory
  | 'manage-members'; // add/remove team members

/**
 * Capability matrix (§4). `true` = allowed unconditionally; `'own'` = allowed
 * only for memories the caller created; `false` = never. `owner`/`admin` are
 * full-power; `member` may write and manage only its own; `reviewer` is
 * read-only.
 */
export const ROLE_CAPABILITIES: Record<Role, Record<WriteAction, boolean | 'own'>> = {
  owner: {
    'write-team-tag': true,
    'set-visibility': true,
    'edit-restricted': true,
    delete: true,
    'manage-members': true,
  },
  admin: {
    'write-team-tag': true,
    'set-visibility': true,
    'edit-restricted': true,
    delete: true,
    'manage-members': true,
  },
  member: {
    'write-team-tag': true,
    'set-visibility': 'own',
    'edit-restricted': 'own',
    delete: 'own',
    'manage-members': false,
  },
  reviewer: {
    'write-team-tag': false,
    'set-visibility': false,
    'edit-restricted': false,
    delete: false,
    'manage-members': false,
  },
};

/** What the caller is trying to write, plus whether they own the target. */
export interface WriteTarget {
  action: WriteAction;
  /** True when the memory being changed was created by the caller. */
  isOwnMemory?: boolean;
}

/**
 * Decide whether the caller may perform a write-side action (§8). Returns an
 * explainable decision, same shape as {@link decideRead}.
 *
 * Single-machine escape hatch: when the caller carries NO roles (the current,
 * pre-multi-user default), every write is allowed with rule `single-machine` —
 * zero friction, exactly today's behavior. The role matrix only engages once a
 * caller is assigned roles by the (future) remote ACL backend. This module
 * defines the decision; wiring a real backend is deferred to the remote phase.
 */
export function authorizeWrite(ctx: Pick<AclContext, 'roles'>, target: WriteTarget): AclDecision {
  const roles = ctx.roles ?? [];
  if (roles.length === 0) {
    return {
      allowed: true,
      rule: 'single-machine',
      reason: 'no roles assigned — single-machine mode grants all writes',
    };
  }

  // The caller may hold several roles; take the most permissive verdict.
  let best: { role: Role; cap: boolean | 'own' } | null = null;
  for (const r of roles) {
    const cap = ROLE_CAPABILITIES[r as Role]?.[target.action];
    if (cap === undefined) continue;
    if (cap === true) {
      best = { role: r as Role, cap };
      break; // can't beat unconditional allow
    }
    if (cap === 'own' && best?.cap !== 'own') best = { role: r as Role, cap };
  }

  if (!best) {
    return { allowed: false, rule: 'role-denied', reason: `no role permits "${target.action}"` };
  }

  const ruleForRole = `role-${best.role}` as AclRule;
  if (best.cap === true) {
    return { allowed: true, rule: ruleForRole, reason: `${best.role} may "${target.action}"` };
  }
  // cap === 'own'
  if (target.isOwnMemory) {
    return {
      allowed: true,
      rule: ruleForRole,
      reason: `${best.role} may "${target.action}" on own memory`,
    };
  }
  return {
    allowed: false,
    rule: 'role-denied',
    reason: `${best.role} may "${target.action}" only on own memory`,
  };
}
