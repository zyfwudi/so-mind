import type { MemoryItem } from '../api/types';

/**
 * One node of the distillation tree: a profile (L2) holds the beliefs (L1) it was
 * built from, a belief holds the evidence (L0) it rests on. Built only from each
 * memory's `sourceIds`, so it needs no extra endpoint.
 */
export interface LineageNode {
  item: MemoryItem;
  children: LineageNode[];
  /** Pointers to memories that are not in the loaded set (deleted, or beyond the page). */
  missing: number;
}

export interface Lineage {
  /** Profiles first, then beliefs no profile claims, then evidence no belief claims. */
  roots: LineageNode[];
  /** How many of each layer are in the loaded set. */
  counts: Record<MemoryItem['layer'], number>;
}

const ORDER: Record<MemoryItem['layer'], number> = { L2: 0, L1: 1, L0: 2 };

/**
 * A memory is a child of every memory that lists it in `sourceIds`, but is shown
 * under only the first such parent so the tree does not repeat itself; the rest
 * still reach it through the detail pane. Cycles cannot form because a parent is
 * always a higher layer than its child.
 */
export function buildLineage(items: readonly MemoryItem[]): Lineage {
  const byId = new Map(items.map((i) => [i.id, i]));
  const counts = { L0: 0, L1: 0, L2: 0 };
  for (const i of items) counts[i.layer]++;

  const claimed = new Set<string>();
  const nodes = new Map<string, LineageNode>();
  const node = (item: MemoryItem): LineageNode => {
    let n = nodes.get(item.id);
    if (!n) {
      n = { item, children: [], missing: 0 };
      nodes.set(item.id, n);
    }
    return n;
  };

  // Highest layer first, so a belief is claimed by a profile before anything else gets to it.
  const sorted = [...items].sort(
    (a, b) => ORDER[a.layer] - ORDER[b.layer] || (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
  );
  for (const parent of sorted) {
    const p = node(parent);
    for (const sid of parent.sourceIds) {
      const child = byId.get(sid);
      if (!child) {
        p.missing++;
        continue;
      }
      if (ORDER[child.layer] <= ORDER[parent.layer] || claimed.has(child.id)) continue;
      claimed.add(child.id);
      p.children.push(node(child));
    }
  }
  const roots = sorted.filter((i) => !claimed.has(i.id)).map(node);
  return { roots, counts };
}

/** What an L2 memory is: the profile distilled from conversation, one the user wrote, or a lesson. */
export type L2Kind = 'persona' | 'profile' | 'lesson';

/** A project's description or instruction file: shown under its project, never among the profiles. */
export function isProjectMemory(item: Pick<MemoryItem, 'kind'>): boolean {
  return item.kind === 'project-understanding' || item.kind === 'project-doc';
}

export function l2KindOf(item: Pick<MemoryItem, 'kind'>): L2Kind {
  return item.kind === 'profile' || item.kind === 'lesson' ? item.kind : 'persona';
}

export const L2_LABEL: Record<L2Kind, string> = {
  persona: 'Persona',
  profile: 'Profile',
  lesson: 'Lesson',
};

/** Every id in the subtree, for "expand all" and for finding the path to a memory. */
export function pathTo(roots: readonly LineageNode[], id: string): string[] {
  const walk = (n: LineageNode, trail: string[]): string[] | undefined => {
    const here = [...trail, n.item.id];
    if (n.item.id === id) return here;
    for (const c of n.children) {
      const hit = walk(c, here);
      if (hit) return hit;
    }
    return undefined;
  };
  for (const r of roots) {
    const hit = walk(r, []);
    if (hit) return hit;
  }
  return [];
}

/**
 * Beliefs from one session, shown together. A belief's `sourceIds` name the session
 * record (L0) it was distilled from, so the record is the group. A belief citing
 * several records goes under the first one it lists; a belief with no loaded record
 * stays outside any group.
 */
export interface SessionGroup {
  /** The session record (L0) the beliefs came from. */
  evidence: MemoryItem;
  beliefs: MemoryItem[];
}

export function groupBeliefsBySession(items: readonly MemoryItem[]): {
  groups: SessionGroup[];
  ungrouped: MemoryItem[];
} {
  const evidence = new Map(items.filter((i) => i.layer === 'L0').map((i) => [i.id, i]));
  const byEvidence = new Map<string, MemoryItem[]>();
  const ungrouped: MemoryItem[] = [];
  for (const b of items) {
    if (b.layer !== 'L1') continue;
    // A session's recap is shown on the session itself, not listed among its beliefs.
    if (b.kind === 'session-summary') continue;
    const home = b.sourceIds.find((s) => evidence.has(s));
    if (!home) {
      ungrouped.push(b);
      continue;
    }
    byEvidence.set(home, [...(byEvidence.get(home) ?? []), b]);
  }
  const newest = (a: MemoryItem, b: MemoryItem) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  const groups = [...byEvidence.entries()]
    .map(([id, beliefs]) => ({
      evidence: evidence.get(id) as MemoryItem,
      beliefs: beliefs.sort(newest),
    }))
    // A session is as new as its newest belief, so a re-distilled one rises.
    .sort((a, b) => (b.beliefs[0]?.updatedAt ?? 0) - (a.beliefs[0]?.updatedAt ?? 0));
  return { groups, ungrouped: ungrouped.sort(newest) };
}

/** Sessions of one project, newest first. `key` is `''` for sessions recorded before workspaces existed. */
export interface WorkspaceGroup {
  key: string;
  groups: SessionGroup[];
  /** Sessions in it that have text no belief reflects yet. */
  pending: number;
}

/**
 * Session groups gathered by the project they were held in. Order follows the session groups
 * it is given, so a project is as new as its newest session; the untagged bucket always goes
 * last, since it says nothing about where the work happened.
 */
export function groupSessionsByWorkspace(groups: readonly SessionGroup[]): WorkspaceGroup[] {
  const by = new Map<string, SessionGroup[]>();
  for (const g of groups) {
    const key = g.evidence.workspace ?? '';
    by.set(key, [...(by.get(key) ?? []), g]);
  }
  const out = [...by.entries()].map(([key, list]) => ({
    key,
    groups: list,
    pending: countPending(list),
  }));
  return [...out.filter((w) => w.key), ...out.filter((w) => !w.key)];
}

/**
 * Short name for a workspace key: `git.example.com/team/repo` shows as `repo`. A local fallback
 * key is `name-<12 hex>`, and the hash is noise to a reader. `''` has no name.
 */
export function workspaceLabel(key: string): string {
  if (!key) return '';
  const last = key.split('/').filter(Boolean).pop() ?? key;
  return last.replace(/-[0-9a-f]{12}$/, '');
}

/** Order of the L2 sections: what describes you first, then what you wrote, then what was learned. */
export const L2_ORDER: readonly L2Kind[] = ['persona', 'profile', 'lesson'];

/** What each L2 section is, in one line, so an empty one still says what will appear there. */
export const L2_HINT: Record<L2Kind, string> = {
  persona: 'Who you are and how you like to work. Built from facts about you.',
  profile: 'Written by you. Pinned, never rewritten or forgotten.',
  lesson: 'Reusable experience drawn from your sessions. Not tied to one project.',
};

/** The L2 memories split by kind, newest first within each, in {@link L2_ORDER}. */
export function groupL2(
  items: readonly MemoryItem[],
): Array<{ kind: L2Kind; items: MemoryItem[] }> {
  const by = new Map<L2Kind, MemoryItem[]>(L2_ORDER.map((k) => [k, []]));
  for (const i of items) if (i.layer === 'L2' && !isProjectMemory(i)) by.get(l2KindOf(i))?.push(i);
  return L2_ORDER.map((kind) => ({
    kind,
    items: (by.get(kind) ?? []).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
  }));
}

/**
 * Where a session stands. `new` = never distilled, or text came in since (the session was
 * continued); `done` = everything so far is folded in; `unknown` = the server gave no status.
 */
export function sessionState(record: Pick<MemoryItem, 'distill'>): 'new' | 'done' | 'unknown' {
  if (!record.distill) return 'unknown';
  return record.distill.pending ? 'new' : 'done';
}

/** Session groups with continued or undistilled ones counted, for the list header. */
export function countPending(groups: readonly SessionGroup[]): number {
  return groups.filter((g) => sessionState(g.evidence) === 'new').length;
}

/** A session record is the one L0 per (agent, session) that turns are appended to. */
export function isSessionRecord(item: Pick<MemoryItem, 'id' | 'layer'>): boolean {
  return item.layer === 'L0' && item.id.startsWith('sess_');
}

/** How far distillation has read into a session: percent done, and how many characters are still unread. */
export function distillProgress(
  d: MemoryItem['distill'],
): { pct: number; unread: number } | undefined {
  if (!d) return undefined;
  const unread = Math.max(0, d.total - d.seen);
  return {
    pct: d.total > 0 ? Math.round((Math.min(d.seen, d.total) / d.total) * 100) : 100,
    unread,
  };
}
