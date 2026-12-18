import type { Server } from 'node:http';
import { dirname } from 'node:path';
import { EMBEDDER_ENV, PROFILE_ENV, parseProfile, readMindEnv } from '../env.js';
import {
  type EmbedderChoice,
  type GatewayEmbeddingConfig,
  parseEmbedderChoice,
} from '../embedding/config.js';
import { type EmbeddingConfig, openProjectMemory } from '../factory.js';
import type { AgentMemory } from '../agent-memory.js';
import type { GatewayConfig } from '../gateway/config.js';
import { MemoryBrowser } from './memories.js';
import { Playground } from './playground.js';
import { createPlaygroundServer } from './server.js';

export const DEFAULT_PLAYGROUND_PORT = 8787;
/** Vite dev server for @so-mind/panel; the only browser origin allowed by default. */
export const DEFAULT_PANEL_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'] as const;

export interface StartPlaygroundOptions {
  /** Store location: `'global'` (default, `~/.so-mind`) or `'project'` (`<cwd>/.so-mind`). */
  storage?: 'global' | 'project';
  /** Explicit store directory; highest precedence. Use a scratch dir to keep experiments apart. */
  storeDir?: string;
  cwd?: string;
  /** Embedder lane. Default: `SO_MIND_EMBEDDER`, unset → gateway (see `resolvePlaygroundEmbedder`). */
  embedder?: EmbedderChoice;
  /** Shared model gateway settings (distinct from the playground API token). */
  gateway?: GatewayConfig;
  port?: number;
  /** Default `127.0.0.1`. Binding anything else requires a `token` (throws otherwise). */
  host?: string;
  token?: string;
  /** Lets the scheduler recall as a named member (read-only). Must differ from `token`. */
  schedulerToken?: string;
  allowedOrigins?: readonly string[];
  log?: (msg: string) => void;
}

export interface RunningPlayground {
  server: Server;
  playground: Playground;
  /** The memory facade the API serves; lets tests and embedders seed data directly. */
  agent: AgentMemory;
  dbPath: string;
  vectorEnabled: boolean;
  url: string;
  close(): Promise<void>;
}

/** Hosts that only accept connections from this machine. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Embedder lane for the playground. Unlike the hook shells, unset means the
 * gateway: the playground exists to tune hybrid retrieval, so it starts with the
 * vector arm and falls back to vectorless on transport failure (`withDegrade`).
 * Any other unrecognised value (e.g. `none`) opts out to the vectorless lane.
 * An explicit `SO_MIND_PROFILE=local` is also an opt-out, so the profile means the same here
 * as in the shells; `profile` is the raw variable, not the parsed value.
 */
export function resolvePlaygroundEmbedder(
  raw: string | undefined,
  profile?: string,
): EmbedderChoice {
  if (raw !== undefined && raw.trim() !== '') return parseEmbedderChoice(raw);
  return (profile ?? '').trim() !== '' && parseProfile(profile) === 'local' ? false : 'gateway';
}

async function probeEmbedder(
  managed: { embedder?: { embedQuery(text: string): Promise<unknown> } },
  log: ((msg: string) => void) | undefined,
): Promise<void> {
  try {
    await managed.embedder?.embedQuery('ping');
  } catch (err) {
    // Transport failures already parked the arm via `withDegrade`; recall keeps working vectorless.
    log?.(`embedder probe failed (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Open the local SQLite store and serve the playground API over it. */
export async function startPlayground(
  opts: StartPlaygroundOptions = {},
): Promise<RunningPlayground> {
  const host = opts.host ?? '127.0.0.1';
  // The playground can read, write and delete the whole local memory store. Without
  // a token the API is unauthenticated, so a non-loopback bind would expose it to
  // any host that can reach the port. Enforced here, not just in the CLI, because
  // `startPlayground` is a public export.
  if (opts.schedulerToken && opts.schedulerToken === opts.token) {
    throw new Error('startPlayground: schedulerToken must differ from token');
  }
  if (!isLoopbackHost(host) && !opts.token) {
    throw new Error(
      `startPlayground: refusing to bind non-loopback host '${host}' without a token — ` +
        'the playground API has no authentication otherwise',
    );
  }

  const choice =
    opts.embedder ??
    (opts.gateway?.embedding?.enabled === undefined
      ? resolvePlaygroundEmbedder(readMindEnv(EMBEDDER_ENV), readMindEnv(PROFILE_ENV))
      : opts.gateway.embedding.enabled ? 'gateway' : false);
  const embedding: false | EmbeddingConfig | GatewayEmbeddingConfig =
    choice === 'gateway' ? { provider: 'gateway' } : choice === 'openai' ? {} : false;
  const { agent, managed, dbPath } = await openProjectMemory({
    embedding,
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.storage ? { storage: opts.storage } : {}),
    ...(opts.storeDir ? { storeDir: opts.storeDir } : {}),
  });

  const playground = new Playground({ agent, managed });
  // Probe in the background so a dead relay flips status to degraded before the
  // first recall, without holding startup on the embedding timeout.
  if (managed.vectorEnabled) void probeEmbedder(managed, opts.log);
  const server = createPlaygroundServer({
    playground,
    memories: new MemoryBrowser(agent, managed, dbPath),
    storeDir: dirname(dbPath),
    ...(opts.gateway?.chat ? { gatewayChat: opts.gateway.chat } : {}),
    ...(opts.token ? { token: opts.token } : {}),
    ...(opts.schedulerToken ? { schedulerToken: opts.schedulerToken } : {}),
    allowedOrigins: opts.allowedOrigins ?? DEFAULT_PANEL_ORIGINS,
    ...(opts.log ? { log: opts.log } : {}),
  });

  const port = opts.port ?? DEFAULT_PLAYGROUND_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    server,
    playground,
    agent,
    dbPath,
    vectorEnabled: managed.vectorEnabled,
    url: `http://${host}:${boundPort}`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await managed.close();
    },
  };
}
