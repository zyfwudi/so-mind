import type { ExecutorInput, LocalAgent } from '../../api/sched';

export interface ExecutorDraft {
  name: string;
  kind: 'command' | 'http' | 'agent';
  agent: LocalAgent;
  mode: 'read' | 'edit';
  model: string;
  /** One argument per line, so nothing is ever parsed as shell syntax. */
  argv: string;
  cwd: string;
  timeout: string;
  /** Environment variable names to pass on, one per line or comma separated. */
  env: string;
  url: string;
}

export const emptyDraft = (): ExecutorDraft => ({
  name: '',
  kind: 'command',
  agent: 'claude',
  mode: 'read',
  model: '',
  argv: '',
  cwd: '',
  timeout: '',
  env: '',
  url: '',
});

const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const names = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((l) => l.trim())
    .filter(Boolean);

function envProblem(env: string[]): string | undefined {
  const bad = env.find((n) => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n));
  if (bad) return `"${bad}" is not an environment variable name.`;
  const reserved = env.find((n) => /^(SO_SCHED_|SO_MIND_|SO_MEMORY_)/i.test(n));
  if (reserved) return `${reserved} is reserved for so-mind and cannot be passed on.`;
  return undefined;
}

function timeoutProblem(text: string): string | undefined {
  if (!text.trim()) return undefined;
  const t = Number(text);
  return Number.isInteger(t) && t >= 1 && t <= 86_400
    ? undefined
    : 'The time limit is a whole number of seconds, 1 to 86400.';
}

export type DraftResult = { ok: true; input: ExecutorInput } | { ok: false; problem: string };

/** The same checks the scheduler makes, so a bad form is caught before it is sent. */
export function draftToInput(d: ExecutorDraft): DraftResult {
  const name = d.name.trim();
  if (!name) return { ok: false, problem: 'Give it a name.' };
  if (name.length > 64) return { ok: false, problem: 'The name is at most 64 characters.' };

  if (d.kind === 'http') {
    const url = d.url.trim();
    if (!url) return { ok: false, problem: 'Enter the address of the service.' };
    return { ok: true, input: { name, kind: 'http', spec: { url } } };
  }

  if (d.kind === 'agent') {
    const cwd = d.cwd.trim();
    if (!cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(cwd)) {
      return { ok: false, problem: 'Enter the folder it works in, as a full path.' };
    }
    const model = d.model.trim();
    if (model && !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/.test(model)) {
      return { ok: false, problem: 'That is not a valid model name.' };
    }
    const env = names(d.env);
    const problem = envProblem(env) ?? timeoutProblem(d.timeout);
    if (problem) return { ok: false, problem };
    const spec: ExecutorInput['spec'] = { agent: d.agent, cwd, mode: d.mode };
    if (model) spec.model = model;
    if (env.length) spec.env = env;
    if (d.timeout.trim()) spec.timeout_s = Number(d.timeout);
    return { ok: true, input: { name, kind: 'agent', spec } };
  }

  const argv = lines(d.argv);
  if (argv.length === 0) return { ok: false, problem: 'Enter the program on the first line.' };
  const env = names(d.env);
  const envBad = envProblem(env);
  if (envBad) return { ok: false, problem: envBad };

  const spec: ExecutorInput['spec'] = { argv };
  if (d.cwd.trim()) spec.cwd = d.cwd.trim();
  if (env.length) spec.env = env;
  const slow = timeoutProblem(d.timeout);
  if (slow) return { ok: false, problem: slow };
  if (d.timeout.trim()) spec.timeout_s = Number(d.timeout);
  return { ok: true, input: { name, kind: 'command', spec } };
}
