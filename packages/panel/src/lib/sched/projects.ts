import type { ProjectChoice } from '../../api/sched';

/** Where a project was found, as one short phrase for a menu line. */
export function projectSource(p: Pick<ProjectChoice, 'from'>): string {
  return p.from.length > 1
    ? 'your tasks, this machine'
    : p.from[0] === 'tasks'
      ? 'your tasks'
      : 'this machine';
}

/**
 * The projects to offer, with the one used last kept at the top even when it was not found this time,
 * so a remembered choice survives a scheduler that could not list it. Each key appears once.
 */
export function projectOptions(found: ProjectChoice[], last?: string): ProjectChoice[] {
  const byKey = new Map(found.map((p) => [p.key, p]));
  const out = [...byKey.values()];
  if (last && !byKey.has(last)) {
    out.unshift({ key: last, label: last.split('/').pop() || last, from: [] });
  } else if (last) {
    const i = out.findIndex((p) => p.key === last);
    if (i > 0) out.unshift(...out.splice(i, 1));
  }
  return out;
}

/** True for a project key (host/owner/repo) and false for anything shaped like a path. */
export function isProjectKey(text: string): boolean {
  const t = text.trim();
  return (
    t.length > 0 && !/^[/~\\]/.test(t) && !/^[A-Za-z]:[\\/]/.test(t) && !t.split('/').includes('..')
  );
}
