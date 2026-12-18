import { readMindEnv } from './env.js';
import { DEFAULT_PLAYGROUND_PORT, isLoopbackHost, startPlayground } from './playground/start.js';

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (args[i + 1] && !args[i + 1].startsWith('--')) {
      flags[a.slice(2)] = args[++i];
    } else {
      flags[a.slice(2)] = 'true';
    }
  }
  return flags;
}

const USAGE = `so-mind-playground — local recall playground API for @so-mind/panel

Usage:
  so-mind-playground [flags]

Flags:
  --port <n>        Listen port (default ${DEFAULT_PLAYGROUND_PORT})
  --host <addr>     Bind address (default 127.0.0.1)
  --store-dir <dir> Store directory (default ~/.so-mind). Use a scratch dir to keep
                    experiments apart from real memory.
  --storage <mode>  'global' (default) or 'project'
  --origin <url>    Extra browser origin to allow (repeatable via comma list)

Env:
  SO_MIND_PLAYGROUND_TOKEN   Require 'Authorization: Bearer <token>' on /api/*
  SO_MIND_SCHEDULER_TOKEN    Second token for the scheduler: may only call POST /api/recall,
                               and is the only one allowed to recall as another member
  SO_MIND_EMBEDDER           gateway (default when unset) | openai | none (vectorless).
                               A gateway failure falls back to vectorless and retries after 30s.

Security: binds to 127.0.0.1 and, without a token, has NO authentication. Binding
any other address requires SO_MIND_PLAYGROUND_TOKEN; it is refused otherwise.
`;

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help || flags.h) {
    process.stdout.write(USAGE);
    return;
  }
  const token = readMindEnv('SO_MIND_PLAYGROUND_TOKEN') || undefined;
  const schedulerToken = readMindEnv('SO_MIND_SCHEDULER_TOKEN') || undefined;
  const host = flags.host ?? '127.0.0.1';
  if (!isLoopbackHost(host) && !token) {
    process.stderr.write(
      'refusing to bind a non-loopback address without SO_MIND_PLAYGROUND_TOKEN\n',
    );
    process.exit(1);
  }
  const storage = flags.storage === 'project' ? 'project' : 'global';
  const extraOrigins = flags.origin ? flags.origin.split(',').map((s) => s.trim()) : [];
  const { DEFAULT_PANEL_ORIGINS } = await import('./playground/start.js');

  const running = await startPlayground({
    host,
    storage,
    ...(flags.port ? { port: Number(flags.port) } : {}),
    ...(flags['store-dir'] ? { storeDir: flags['store-dir'] } : {}),
    ...(token ? { token } : {}),
    ...(schedulerToken ? { schedulerToken } : {}),
    allowedOrigins: [...DEFAULT_PANEL_ORIGINS, ...extraOrigins],
    log: (m) => process.stderr.write(`so-mind-playground: ${m}\n`),
  });
  process.stderr.write(
    `so-mind-playground: ${running.url}  store=${running.dbPath}  ` +
      `vector=${running.vectorEnabled ? 'on' : 'off (FTS + graph only)'}  auth=${token ? 'token' : 'none'}\n`,
  );
  const stop = () => void running.close().finally(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  process.stderr.write(
    `so-mind-playground: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
