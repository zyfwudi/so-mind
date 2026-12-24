import { readMindEnv } from '@so-mind/agent';

/**
 * Proxy configuration — resolved from env vars and CLI flags. Pure data + a
 * pure resolver so it's testable without a running server.
 */

/** Default upstream bases. Overridable so users can point at compatible endpoints. */
export const DEFAULT_OPENAI_UPSTREAM = 'https://api.openai.com';
export const DEFAULT_ANTHROPIC_UPSTREAM = 'https://api.anthropic.com';
export const DEFAULT_PORT = 8788;
/** Local-only by default — see SEC-UNAUTH note in README before binding wider. */
export const DEFAULT_HOST = '127.0.0.1';
/**
 * Default token budget for injected memory per turn. Greedy-packed by
 * `assembleContext` (core region = 30% via its default coreRatio). Kept modest
 * so injection stays token-thrifty; raise via `--inject-budget`.
 */
export const DEFAULT_INJECT_TOKEN_BUDGET = 1500;
/**
 * Idle-session distillation is ON by default so the proxy's persona chain
 * (capture L0 → distill L1 → promote L2) runs out of the box, matching the
 * Claude Code hook. HTTP has no session-end signal; the long-lived proxy
 * approximates one by distilling a session once it's been idle this long.
 */
export const DEFAULT_DISTILL_ENABLED = true;
/** Distill a session after 30 min of inactivity (the session-end analog). */
export const DEFAULT_DISTILL_IDLE_MS = 30 * 60 * 1000;
/**
 * Hard-forget maintenance is ON by default. Soft forget already runs at read
 * time inside the ranker; the hard pass (retention tiers → sweep → graph decay
 * → capacity/stale eviction) is batch-only and needs a scheduler. Without it
 * tombstones and graph edges accumulate unbounded — the ledger never shrinks.
 */
export const DEFAULT_MAINTENANCE_ENABLED = true;
/**
 * Run maintenance every 6h. Low frequency on purpose: it enumerates the whole
 * ledger, and retention tiers shift on a scale of days, not minutes.
 */
export const DEFAULT_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface ProxyConfig {
  port: number;
  host: string;
  /** Upstream base URL for OpenAI-compatible `/v1/chat/completions` and `/v1/responses`. */
  openaiUpstream: string;
  /** Upstream base URL for Anthropic `/v1/messages`. */
  anthropicUpstream: string;
  /** Hard token budget for injected memory per turn (see assembleContext). */
  injectTokenBudget: number;
  /** Whether the idle-session distiller runs (persona chain trigger). */
  distillEnabled: boolean;
  /** Idle time (ms) before a tracked session is distilled into an L1 episode. */
  distillIdleMs: number;
  /** Whether the periodic hard-forget maintenance pass runs. */
  maintenanceEnabled: boolean;
  /** Interval (ms) between hard-forget maintenance passes. */
  maintenanceIntervalMs: number;
}

/** Strip a single trailing slash so `${base}${path}` never doubles it. */
function trimTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function parsePort(v: string | undefined, fallback: number): number {
  const n = Number.parseInt((v ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 && n < 65536 ? n : fallback;
}

/** Parse a positive integer token budget, falling back on garbage/≤0. */
function parseBudget(v: string | undefined, fallback: number): number {
  const n = Number.parseInt((v ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Parse an on/off toggle. Truthy: unset (→ default), `true`/`on`/`1`/`yes`.
 * Off: `false`/`off`/`0`/`no`. Anything else falls back to the default.
 */
function parseToggle(v: string | undefined, fallback: boolean): boolean {
  const s = (v ?? '').trim().toLowerCase();
  if (s === '') return fallback;
  if (s === 'true' || s === 'on' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === 'off' || s === '0' || s === 'no') return false;
  return fallback;
}

/** Parse an idle window given in MINUTES into ms, falling back on garbage/≤0. */
function parseIdleMinutes(v: string | undefined, fallbackMs: number): number {
  const n = Number.parseInt((v ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n * 60 * 1000 : fallbackMs;
}

/** Parse an interval given in HOURS into ms, falling back on garbage/≤0. */
function parseIntervalHours(v: string | undefined, fallbackMs: number): number {
  const n = Number.parseInt((v ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n * 60 * 60 * 1000 : fallbackMs;
}

/**
 * Resolve config from CLI flags (highest precedence) then env then defaults.
 * `flags` is a parsed `--key value` map; unknown keys are ignored.
 */
export function resolveConfig(flags: Record<string, string> = {}): ProxyConfig {
  return {
    port: parsePort(flags.port ?? readMindEnv('SO_MIND_PROXY_PORT'), DEFAULT_PORT),
    host: (flags.host ?? readMindEnv('SO_MIND_PROXY_HOST') ?? DEFAULT_HOST).trim() || DEFAULT_HOST,
    openaiUpstream: trimTrailingSlash(
      (flags['openai-url'] ?? readMindEnv('SO_MIND_PROXY_OPENAI_URL') ?? DEFAULT_OPENAI_UPSTREAM).trim() ||
        DEFAULT_OPENAI_UPSTREAM,
    ),
    anthropicUpstream: trimTrailingSlash(
      (
        flags['anthropic-url'] ??
        readMindEnv('SO_MIND_PROXY_ANTHROPIC_URL') ??
        DEFAULT_ANTHROPIC_UPSTREAM
      ).trim() || DEFAULT_ANTHROPIC_UPSTREAM,
    ),
    injectTokenBudget: parseBudget(
      flags['inject-budget'] ?? readMindEnv('SO_MIND_PROXY_INJECT_BUDGET'),
      DEFAULT_INJECT_TOKEN_BUDGET,
    ),
    distillEnabled: parseToggle(
      flags.distill ?? readMindEnv('SO_MIND_PROXY_DISTILL'),
      DEFAULT_DISTILL_ENABLED,
    ),
    distillIdleMs: parseIdleMinutes(
      flags['distill-idle'] ?? readMindEnv('SO_MIND_PROXY_DISTILL_IDLE_MIN'),
      DEFAULT_DISTILL_IDLE_MS,
    ),
    maintenanceEnabled: parseToggle(
      flags.maintenance ?? readMindEnv('SO_MIND_PROXY_MAINTENANCE'),
      DEFAULT_MAINTENANCE_ENABLED,
    ),
    maintenanceIntervalMs: parseIntervalHours(
      flags['maintenance-interval'] ?? readMindEnv('SO_MIND_PROXY_MAINTENANCE_INTERVAL_H'),
      DEFAULT_MAINTENANCE_INTERVAL_MS,
    ),
  };
}
