import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveWorkspace } from '@so-mind/agent';

export type CodingClient = 'claude' | 'codex';
export interface LaunchOptions {
  client: CodingClient;
  proxyUrl?: string;
  session?: string;
  workspace?: string;
  cwd?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}

const TAG = /^[\w.@:/-]{1,200}$/;
const OWNED_HEADERS = /^\s*x-so-(?:mind|memory)-(?:session|workspace|client)\s*:/i;

/** Only the trusted local proxy can receive credentials and local memory tags. */
export function localProxyUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Proxy URL must be a loopback HTTP origin, without a path or credentials');
  }
  return url.origin;
}

export function createLaunch(options: LaunchOptions) {
  const env = { ...(options.env ?? process.env) };
  const proxy = localProxyUrl(options.proxyUrl ?? env.SO_MIND_CODING_PROXY_URL ?? 'http://127.0.0.1:8788');
  const session = options.session ?? randomUUID();
  const workspace = options.workspace ?? resolveWorkspace(options.cwd);
  if (!TAG.test(session) || !TAG.test(workspace)) throw new Error('Invalid session or workspace tag');
  // Client namespace prevents a shared local run label from combining unrelated agents.
  const sessionId = `${options.client}:${session}`;
  if (!TAG.test(sessionId)) throw new Error('Session tag too long');
  const args = [...(options.args ?? [])];
  if (options.client === 'claude') {
    // Never silently hijack a subscription, enterprise provider or managed route.
    if (['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
      .some(key => env[key] && env[key] !== '0' && env[key] !== 'false')) {
      throw new Error('This launcher supports direct Anthropic Messages gateways, not managed cloud providers');
    }
    if (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) {
      throw new Error('Set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN for the selected upstream first');
    }
    env.ANTHROPIC_BASE_URL = proxy;
    const headers = (env.ANTHROPIC_CUSTOM_HEADERS ?? '').split(/\r?\n/)
      .filter(line => line.trim() && !OWNED_HEADERS.test(line));
    headers.push('x-so-mind-client: claude', `x-so-mind-session: ${sessionId}`, `x-so-mind-workspace: ${workspace}`);
    env.ANTHROPIC_CUSTOM_HEADERS = headers.join('\n');
    return { command: 'claude', args, env, sessionId, workspace, proxy };
  }

  // A custom Responses provider uses the caller's own API key; no auth.json
  // extraction, ChatGPT subscription impersonation, or settings file edits.
  if (!env.OPENAI_API_KEY) throw new Error('Set OPENAI_API_KEY for the selected Responses upstream first');
  env.SO_MIND_CODING_SESSION = sessionId;
  env.SO_MIND_CODING_WORKSPACE = workspace;
  const config = [
    'model_provider="so_mind"',
    'model_providers.so_mind.name="SoMind"',
    `model_providers.so_mind.base_url=${JSON.stringify(proxy + '/v1')}`,
    'model_providers.so_mind.wire_api="responses"',
    'model_providers.so_mind.env_key="OPENAI_API_KEY"',
    'model_providers.so_mind.requires_openai_auth=false',
    'model_providers.so_mind.supports_websockets=false',
    'model_providers.so_mind.env_http_headers={"x-so-mind-session"="SO_MIND_CODING_SESSION","x-so-mind-workspace"="SO_MIND_CODING_WORKSPACE"}',
  ].flatMap(value => ['-c', value]);
  return { command: 'codex', args: [...config, ...args], env, sessionId, workspace, proxy };
}

/** Child-only configuration; preserves stdio, exit status and working directory. */
export async function runClient(options: LaunchOptions): Promise<number> {
  const launch = createLaunch(options);
  // Don't run if the proxy isn't up: prevents an unexpected fallback route.
  const response = await fetch(launch.proxy + '/healthz', { signal: AbortSignal.timeout(3000), redirect: 'error' });
  if (!response.ok || (await response.json() as { status?: string }).status !== 'ok') {
    throw new Error('SoMind proxy is not healthy');
  }
  process.stderr.write(`SoMind: ${launch.sessionId} · ${launch.workspace} via ${launch.proxy}\n`);
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, { cwd: options.cwd, env: launch.env, stdio: 'inherit', shell: false });
    // Preserve the parent's foreground process/TTY; forward explicit termination.
    const terminate = () => child.kill('SIGTERM');
    process.once('SIGTERM', terminate);
    child.once('error', err => { process.off('SIGTERM', terminate); reject(err); });
    child.once('exit', (code, signal) => {
      process.off('SIGTERM', terminate);
      resolve(code ?? (signal === 'SIGINT' ? 130 : 143));
    });
  });
}
