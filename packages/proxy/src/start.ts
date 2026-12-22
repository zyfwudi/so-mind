import type { Server } from 'node:http';
import { open, type OpenOptions } from './open.js';
import { resolveConfig, type ProxyConfig } from './config.js';
import { createProxyServer } from './server.js';
import { SessionDistiller } from './distill.js';
import { MaintenanceScheduler } from './maintenance.js';

export interface StartProxyOptions extends OpenOptions {
  /** CLI-flag overrides forwarded to `resolveConfig`. */
  flags?: Record<string, string>;
  /** Log sink. Defaults to console.error. Pass a no-op to silence. */
  log?: (msg: string) => void;
}

export interface RunningProxy {
  server: Server;
  config: ProxyConfig;
  agentId: string;
  dbPath: string;
  vectorEnabled: boolean;
  close(): Promise<void>;
}

/**
 * Open memory, build the proxy server, and start listening. Resolves once the
 * socket is bound. The returned handle exposes `close()` for graceful shutdown
 * (used by tests and signal handlers).
 */
export async function startProxy(opts: StartProxyOptions = {}): Promise<RunningProxy> {
  const log = opts.log ?? ((msg: string) => process.stderr.write(`so-mind-proxy: ${msg}\n`));
  const config = resolveConfig(opts.flags ?? {});
  // `vectorEnabled` is only reported to the CLI (lane label); the server itself
  // no longer needs it — the vectorless lane has no arm to gate off.
  const { agent, agentId, dbPath, vectorEnabled } = await open(opts);

  // Idle-session distiller: the proxy's session-end analog. Drives the facade's
  // distill → consolidate once a session goes idle so the consolidation chain
  // (persona + sweep + reflection) runs here just as it does behind the Claude
  // Code hook's SessionEnd event.
  const distiller = config.distillEnabled
    ? new SessionDistiller(agent, { idleMs: config.distillIdleMs, log })
    : undefined;
  distiller?.start();

  // Hard-forget scheduler: soft forget runs at read time in the ranker, but the
  // batch pass (retention → sweep → graph decay → stale eviction) is
  // deliberately never triggered by recall, so it needs a clock. The proxy is
  // the only shell long-lived enough to own one.
  const maintenance = config.maintenanceEnabled
    ? new MaintenanceScheduler(agent, { intervalMs: config.maintenanceIntervalMs, log })
    : undefined;
  maintenance?.start();

  const server = createProxyServer({
    agent,
    config,
    log,
    ...(distiller ? { distiller } : {}),
  });

  await new Promise<void>((resolve) => server.listen(config.port, config.host, resolve));

  return {
    server,
    config,
    agentId,
    dbPath,
    vectorEnabled,
    close() {
      // Stop new sweeps, close the socket, then flush in-flight sessions so a
      // graceful shutdown still distills what was captured (not lost on exit).
      distiller?.stop();
      maintenance?.stop();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }).then(() => distiller?.flushAll());
    },
  };
}
