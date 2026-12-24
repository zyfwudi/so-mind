import { DEFAULT_ANTHROPIC_UPSTREAM, DEFAULT_OPENAI_UPSTREAM } from './config.js';
import { startProxy } from './start.js';

/** Parse `--key value` and `--key=value` flags into a map. Booleans → 'true'. */
function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        flags[a.slice(2)] = next;
        i++;
      } else {
        flags[a.slice(2)] = 'true';
      }
    }
  }
  return flags;
}

const USAGE = `so-mind-proxy — LLM memory-injection proxy (so-mind)

Point your agent's baseURL at this proxy. It injects relevant memory into every
request, forwards to the real upstream, and captures the reply as new memory.

Usage:
  so-mind-proxy start [flags]      Start the proxy server

Flags:
  --port <n>              Listen port (default 8788, env SO_MIND_PROXY_PORT)
  --host <addr>           Bind address (default 127.0.0.1, env SO_MIND_PROXY_HOST)
  --openai-url <url>      OpenAI upstream base (default ${DEFAULT_OPENAI_UPSTREAM})
  --anthropic-url <url>   Anthropic upstream base (default ${DEFAULT_ANTHROPIC_UPSTREAM})
  --inject-budget <n>     Token budget for injected memory per turn (default 1500,
                          env SO_MIND_PROXY_INJECT_BUDGET)
  --distill <on|off>      Distill idle sessions into L1 episodes + evolve the
                          persona (default on, env SO_MIND_PROXY_DISTILL)
  --distill-idle <min>    Minutes of session inactivity before distilling
                          (default 30, env SO_MIND_PROXY_DISTILL_IDLE_MIN)
  --maintenance <on|off>  Periodic hard-forget pass: retention tiers, sweep,
                          graph decay, stale eviction (default on,
                          env SO_MIND_PROXY_MAINTENANCE)
  --maintenance-interval <h>
                          Hours between hard-forget passes (default 6,
                          env SO_MIND_PROXY_MAINTENANCE_INTERVAL_H)
  --storage <mode>        'global' (default) or 'project'

Endpoints:
  POST /v1/chat/completions   OpenAI-compatible
  POST /v1/messages           Anthropic Messages
  POST /v1/responses          OpenAI Responses
  POST /v1/messages/count_tokens, /v1/responses/compact, /v1/responses/input_tokens
  GET  /v1/models, /v1/models/<id>   Compatibility passthrough
  GET  /healthz               Liveness

Security: binds to 127.0.0.1 by default and forwards the client's own upstream
credentials (Authorization / x-api-key) — it adds NO auth of its own. If you
bind to 0.0.0.0, put access control in front of it.
`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'start': {
      const flags = parseFlags(rest);
      const running = await startProxy({
        flags,
        ...(flags.storage === 'project' || flags.storage === 'global'
          ? { storage: flags.storage }
          : {}),
      });
      const { config, agentId, dbPath, vectorEnabled } = running;
      process.stdout.write(
        `so-mind-proxy listening on http://${config.host}:${config.port}\n` +
          `  openai    → ${config.openaiUpstream}/v1/chat/completions\n` +
          `  anthropic → ${config.anthropicUpstream}/v1/messages\n` +
          `  agentId=${agentId} db=${dbPath} vector=${vectorEnabled ? 'on' : 'off'}\n`,
      );
      if (config.host === '0.0.0.0') {
        process.stdout.write(
          '  ⚠ bound to 0.0.0.0 with no built-in auth — put access control in front of it.\n',
        );
      }
      // Keep the process alive until interrupted.
      const shutdown = () => {
        running.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return 0;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`Unknown command: ${cmd}\n\n${USAGE}`);
      return 1;
  }
}

main()
  .then((code) => {
    // `start` keeps the event loop alive via listeners; only non-server commands
    // fall through to set an exit code here.
    if (code !== 0) process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`so-mind-proxy: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
