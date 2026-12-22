import type {
  LocalAgent,
  LocalAgentInfo,
  LocalChoice,
  LocalInfo,
  LocalWorkspace,
  RunningSession,
} from '../../api/sched';

export const installedAgents = (info: LocalInfo): LocalAgentInfo[] =>
  info.agents.filter((a) => a.installed);

/** The agent to preselect: the first one installed. Never one that is not there. */
export function defaultAgent(info: LocalInfo): LocalAgent | undefined {
  return installedAgents(info)[0]?.id;
}

/**
 * Folders to offer for an agent: the ones it has worked in come first, then the rest, each group
 * already ordered by recent use. Nothing is dropped, because any known folder may suit any agent.
 */
export function workspacesFor(info: LocalInfo, agent: LocalAgent): LocalWorkspace[] {
  const known = info.workspaces.filter((w) => w.seen_by.includes(agent));
  const other = info.workspaces.filter((w) => !w.seen_by.includes(agent));
  return [...known, ...other];
}

/** A folder path as a short, readable line: the last two parts, with the home folder shortened. */
export function shortPath(path: string): string {
  const parts = path
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .filter(Boolean);
  if (parts.length <= 2) return path;
  return `…/${parts.slice(-2).join('/')}`;
}

/** The sessions this agent has open, newest first. These are the folders a person is working in right now. */
export const openSessionsFor = (info: LocalInfo, agent: LocalAgent): RunningSession[] =>
  info.running.filter((r) => r.agent === agent);

/** Whether another agent is open in this folder, so a second one would be working beside it. */
export const openElsewhere = (info: LocalInfo, agent: LocalAgent, path: string): RunningSession[] =>
  info.running.filter((r) => r.path === path && r.agent !== agent);

/** "3 min ago", "2 h ago", "1 day ago": how long a session has been open, kept coarse on purpose. */
export function openFor(seconds: number): string {
  if (seconds < 90) return 'just now';
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  if (seconds < 129_600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} d`;
}

export type ChoiceProblem = 'no-agent' | 'no-folder' | 'not-full-path';

/** What is missing before a run can start, in the order a person would fix it. */
export function choiceProblem(c: Partial<LocalChoice>): ChoiceProblem | undefined {
  if (!c.agent) return 'no-agent';
  const cwd = c.cwd?.trim();
  if (!cwd) return 'no-folder';
  if (!cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(cwd)) return 'not-full-path';
  return undefined;
}

export const PROBLEM_TEXT: Record<ChoiceProblem, string> = {
  'no-agent': 'No coding agent was found on this machine.',
  'no-folder': 'Choose the folder it should work in.',
  'not-full-path': 'Enter the folder as a full path.',
};

/** The sentence a person confirms before anything starts. */
export function runWarning(
  agent: LocalAgentInfo | undefined,
  mode: LocalChoice['mode'],
  folder: string,
  interactive = false,
): string {
  const name = agent?.label ?? 'The agent';
  if (interactive) {
    const may =
      mode === 'edit'
        ? 'It may change files there once you approve each step.'
        : 'It starts read only and asks before anything else.';
    return `A new ${name} window opens in ${folder} with the task and the memory you can read already typed in. ${may} Finish the work in that window, then mark the task done here.`;
  }
  const what =
    mode === 'edit'
      ? 'It may change files in that folder, as you. Anything outside it, or any risky action, is refused.'
      : 'It can read the folder and report back. It cannot change files.';
  return `${name} runs in ${folder}. ${what} It is given the task and the memory you can read for it.`;
}
