import { withBatching, type CleanTextOptions, type Embedder } from '@so-mind/mem';
import { EMBEDDER_ENV, EMBED_TIMEOUT_MS_ENV, EMBED_TOKEN_ENV, readMindEnv, withProfile } from '../env.js';
import { resolveGatewayConfig, readGatewayPositiveInt, GATEWAY_BATCH_DEFAULTS, type GatewayConfig } from '../gateway/config.js';
import { withInputDowngrade } from './downgrade.js';
import {
  GATEWAY_DEFAULT_BASE_URL,
  GATEWAY_DEFAULT_DIMENSIONS,
  GATEWAY_DEFAULT_MCP_PROXY_PATH,
  GATEWAY_DEFAULT_MODEL,
  GATEWAY_DEFAULT_PATH,
  GatewayEmbedder,
} from './gateway.js';

/**
 * Config for the internal gateway provider. `provider: 'gateway'` is the
 * discriminant the facade narrows on — it also keeps this shape from colliding
 * with the kernel-backed `EmbeddingConfig`, which has no such field.
 */
export interface GatewayEmbeddingConfig {
  provider: 'gateway';
  /**
   * Value of the `token` cookie. Omit to read {@link EMBED_TOKEN_ENV} from the
   * environment, and if that is unset the placeholder `{{ulp_token}}` is sent
   * for the backend relay to substitute — the normal case. Never hardcode a
   * real token; it is a credential.
   */
  token?: string;
  baseUrl?: string;
  /** Relay path. Default `/rest`. */
  path?: string;
  /** Downstream route sent as `mcp-proxy-path`. Default the embeddings route. */
  mcpProxyPath?: string;
  model?: string;
  dimensions?: number;
  /**
   * Texts per request. Default 32 (see {@link GATEWAY_DEFAULTS} for the measured
   * sweep); the endpoint accepts an `input` array and its per-request cost is
   * dominated by fixed overhead. Set 1 to send one string per call — the request
   * shape switches to an array automatically above 1.
   */
  batchSize?: number;
  /** Parallel in-flight requests. Default 8. */
  concurrency?: number;
  /**
   * Retries per request. Default 2, below the kernel's default of 3: a 401 or a
   * malformed-envelope failure is deterministic, so extra attempts only add
   * latency.
   */
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Input cleaning. Applied by the facade, outside the retry wrapper. */
  cleanText?: CleanTextOptions | false;
}

/**
 * Batch/concurrency defaults come from a measured sweep over the gateway
 * (176 chunks × ~1000 tokens, the per-question shape): the endpoint takes a
 * plain `input` array and its per-request cost is dominated by a ~4-5s fixed
 * overhead, so larger batches are nearly free up to a point.
 *
 *   batch/conc   16/4(旧)   32/4   64/4   128/4   16/8   32/8   64/8
 *   wall         21.9s      10.6s  7.8s   10.1s   9.0s   6.0s   7.4s
 *
 * 32/8 is the knee: as fast as 64/8 while keeping the per-request token budget
 * half as large (32 × 6144 ≈ 197k vs 394k), which matters because
 * `approxTokenLength` undercounts code/URL/JSON and 128+ regressed. Zero
 * failures across the sweep — no 429s, so the concurrency raise is safe.
 */
export const GATEWAY_DEFAULTS = {
  baseUrl: GATEWAY_DEFAULT_BASE_URL,
  path: GATEWAY_DEFAULT_PATH,
  mcpProxyPath: GATEWAY_DEFAULT_MCP_PROXY_PATH,
  model: GATEWAY_DEFAULT_MODEL,
  dimensions: GATEWAY_DEFAULT_DIMENSIONS,
  ...GATEWAY_BATCH_DEFAULTS,
} as const;

/**
 * Build the gateway embedder. Precedence is explicit config → environment →
 * built-in default.
 *
 * Never returns `undefined`: the backend relay substitutes the token cookie
 * from the caller's session, so an embedder with the `{{ulp_token}}`
 * placeholder is fully functional and no local credential is required. Setting
 * `SO_MIND_EMBED_TOKEN` (or `config.token`) merely overrides the cookie value
 * for relays that expect a concrete token.
 *
 * `env` is a parameter so tests can exercise resolution without touching the
 * real `process.env`.
 */
export function resolveGatewayEmbedder(
  config: GatewayEmbeddingConfig,
  env: Record<string, string | undefined> = process.env,
  gateway?: GatewayConfig,
): Embedder {
  // Explicit legacy options override their equivalent shared config fields.
  const c = resolveGatewayConfig({
    ...gateway,
    token: config.token || gateway?.token,
    baseUrl: config.baseUrl ?? gateway?.baseUrl,
    relayPath: config.path ?? gateway?.relayPath,
    fetch: config.fetch ?? gateway?.fetch,
    embedding: {
      ...gateway?.embedding,
      proxyPath: config.mcpProxyPath ?? gateway?.embedding?.proxyPath,
      model: config.model ?? gateway?.embedding?.model,
      dimensions: config.dimensions ?? gateway?.embedding?.dimensions,
      timeoutMs: config.timeoutMs ?? gateway?.embedding?.timeoutMs,
      cleanText: config.cleanText ?? gateway?.embedding?.cleanText,
      retryDelayMs: config.retryDelayMs ?? gateway?.embedding?.retryDelayMs,
      retries: config.retries ?? gateway?.embedding?.retries,
      concurrency: config.concurrency ?? gateway?.embedding?.concurrency,
      batchSize: config.batchSize ?? gateway?.embedding?.batchSize,
    },
  }, env);
  const base = new GatewayEmbedder({
    token: c.token,
    baseUrl: c.baseUrl,
    path: c.relayPath,
    mcpProxyPath: c.embedding.proxyPath,
    model: c.embedding.model,
    dimensions: c.embedding.dimensions,
    timeoutMs: c.embedding.timeoutMs,
    ...(c.fetch ? { fetch: c.fetch } : {}),
  });

  // Retries wrap only the network call; input cleaning is layered on top of
  // this by the facade so cleaning never runs once per attempt.
  const batched = withBatching(base, {
    batchSize: c.embedding.batchSize,
    concurrency: c.embedding.concurrency,
    retries: c.embedding.retries,
    retryDelayMs: c.embedding.retryDelayMs,
  });
  // Outermost of the three: the gateway rejects the whole request when any input
  // is too long, so a batch-level failure must shorten every text and retry once.
  return withInputDowngrade(batched);
}

/**
 * Timeout override from the environment, shared by both remote lanes. Exported
 * so the OpenAI branch reads the same knob as the gateway branch.
 */
export function resolveEmbedTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  return readGatewayPositiveInt(readMindEnv(EMBED_TIMEOUT_MS_ENV, env), EMBED_TIMEOUT_MS_ENV);
}

/** Embedder lane a shell may select. `false` is the vectorless lane. */
export type EmbedderChoice = false | 'openai' | 'gateway';

/**
 * Normalise the {@link EMBEDDER_ENV} value. Shared by every shell so the
 * string matching lives in one place; anything unrecognised is the vectorless
 * lane rather than an error, keeping an always-available memory the default.
 */
export function parseEmbedderChoice(raw: string | undefined): EmbedderChoice {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'openai' || v === 'gateway' ? v : false;
}

/**
 * The shells' embedder lane: `SO_MIND_EMBEDDER` when set, else what `SO_MIND_PROFILE` implies,
 * else the vectorless lane. One call for every shell, so none of them reads the variable itself.
 */
export function embedderChoiceFromEnv(
  env: Record<string, string | undefined> = process.env,
): EmbedderChoice {
  return parseEmbedderChoice(withProfile(env)[EMBEDDER_ENV]);
}
