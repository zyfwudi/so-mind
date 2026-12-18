import { HttpEmbedder, type EmbedderResponse, type HttpEmbedderOptions } from '@so-memory/mem';

/**
 * Why this lives in the agent layer and not the kernel: the kernel's
 * `HttpEmbedder` owns transport only (fetch, timeout, abort, body read). This
 * gateway's protocol is proprietary on three counts — a `Cookie: token=...`
 * credential header that is rewritten by the backend relay, an `mcp-proxy-path`
 * header carrying the real route, and a response wrapped in an `info` envelope.
 * Teaching the kernel a proprietary protocol would break its "zero protocol
 * binding" rule, so the adapter belongs here, where IO and protocol concerns
 * live.
 */
export interface GatewayEmbedderOptions {
  /**
   * Value of the `token` cookie. Defaults to {@link GATEWAY_PLACEHOLDER_TOKEN}:
   * the relay replaces that placeholder with the caller's real `ulp_token`, so
   * no credential has to live in this process. A secret — never logged or
   * echoed in errors.
   */
  token?: string;
  /** Origin, e.g. `http://127.0.0.1:30001`. Trailing slash is trimmed. */
  baseUrl?: string;
  /** Path appended to `baseUrl`. Default `/rest` (the relay endpoint). */
  path?: string;
  /**
   * Route the relay should forward to, sent as `mcp-proxy-path`. Default
   * `/v1/embeddings`.
   */
  mcpProxyPath?: string;
  model?: string;
  /** Expected vector length. Mismatched responses are rejected, not truncated. */
  dimensions?: number;
  timeoutMs?: number;
  /** Injection seam for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * Gateway failure. Carries the HTTP status and the envelope's `code` for
 * callers that want to branch, but its `message` deliberately contains only
 * status, code, and a truncated `msg` — never the request headers or body,
 * which hold the token.
 */
export class GatewayEmbeddingError extends Error {
  readonly status: number | undefined;
  readonly code: number | undefined;

  constructor(message: string, status?: number, code?: number) {
    super(message);
    this.name = 'GatewayEmbeddingError';
    this.status = status;
    this.code = code;
  }
}

export const GATEWAY_DEFAULT_BASE_URL = 'http://127.0.0.1:30001';
/** Relay endpoint; the real route travels in `mcp-proxy-path`. */
export const GATEWAY_DEFAULT_PATH = '/rest';
/** Downstream route the relay forwards the request to. */
export const GATEWAY_DEFAULT_MCP_PROXY_PATH =
  '/v1/embeddings';
/**
 * Sentinel the relay substitutes with the caller's `ulp_token`. Sending it is
 * safe: an unreplaced placeholder is rejected downstream, never treated as a
 * valid credential.
 */
export const GATEWAY_PLACEHOLDER_TOKEN = '{{ulp_token}}';
export const GATEWAY_DEFAULT_MODEL = 'azure-text-embedding-3-large';
export const GATEWAY_DEFAULT_DIMENSIONS = 1536;
/**
 * The relay fronts a model call whose latency is dominated by fixed overhead;
 * measured end-to-end on one endpoint: 0.9s, 1.4s, 3.3s, 4.0s, 7.3s, 12.3s.
 * A 10s ceiling failed real writes, so 30s is the floor for "slow but alive".
 * Override with `SO_MEMORY_EMBED_TIMEOUT_MS` or `config.timeoutMs`.
 */
export const GATEWAY_DEFAULT_TIMEOUT_MS = 30_000;
/** Upper bound on how much of the gateway's `msg` we surface in an error. */
const MSG_MAX_CHARS = 200;

/** Response envelope. Only `code` and `info.data` are load-bearing. */
interface GatewayEnvelope {
  code?: unknown;
  msg?: unknown;
  info?: { data?: unknown };
}

/**
 * Embedding provider for the internal LLM gateway.
 *
 * Carries no transport or retry logic of its own: transport comes from the
 * kernel's {@link HttpEmbedder}, retries from composing with `withBatching`, so
 * both are configured in one place instead of stacking.
 */
export class GatewayEmbedder extends HttpEmbedder {
  constructor(opts: GatewayEmbedderOptions) {
    super(buildHttpOptions(opts));
  }
}

/**
 * Resolve the endpoint and dimensions once, then close over them in `request`
 * and `parse`. A free function because both callbacks must exist before
 * `super()` runs.
 */
function buildHttpOptions(opts: GatewayEmbedderOptions): HttpEmbedderOptions {
  const token = opts.token || GATEWAY_PLACEHOLDER_TOKEN;
  const model = opts.model ?? GATEWAY_DEFAULT_MODEL;
  const dimensions = opts.dimensions ?? GATEWAY_DEFAULT_DIMENSIONS;
  const base = (opts.baseUrl ?? GATEWAY_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const path = opts.path ?? GATEWAY_DEFAULT_PATH;
  const endpoint = `${base}${path.startsWith('/') ? path : `/${path}`}`;
  const mcpProxyPath = opts.mcpProxyPath ?? GATEWAY_DEFAULT_MCP_PROXY_PATH;
  warnIfTokenTravelsInClear(base);

  return {
    name: 'gateway',
    model,
    dimensions,
    timeoutMs: opts.timeoutMs ?? GATEWAY_DEFAULT_TIMEOUT_MS,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    request: (texts) => ({
      url: endpoint,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        // The relay reads the real route from this header and swaps the token
        // cookie for the caller's `ulp_token`, so the secret never passes
        // through this process.
        'mcp-proxy-path': mcpProxyPath,
        cookie: `token=${token}`,
      },
      // Single input is sent as a bare string, matching the endpoint's
      // documented shape; an array is only used when a caller raised the batch.
      body: {
        input: texts.length === 1 ? texts[0] : texts,
        model,
        dimensions,
      },
    }),
    parse: (res) => parseEnvelope(res, dimensions),
  };
}

/**
 * Unwrap `{code, info:{data:[{embedding, index}]}, msg}`. Validates the
 * envelope code, the row count, and every vector's length — a wrong-length
 * vector would otherwise be written to the vector store and corrupt scoring
 * silently.
 */
function parseEnvelope(
  { status, raw, expected }: EmbedderResponse,
  dimensions: number,
): Float32Array[] {
  let json: GatewayEnvelope;
  try {
    json = JSON.parse(raw) as GatewayEnvelope;
  } catch {
    throw new GatewayEmbeddingError(
      `gateway embeddings returned a non-JSON body (HTTP ${status})`,
      status,
    );
  }

  // `Number()` tolerates a string-typed code; NaN falls through to the throw.
  const code = Number(json?.code);
  if (status < 200 || status >= 300 || code !== 200) {
    const msg = String(json?.msg ?? '').slice(0, MSG_MAX_CHARS);
    throw new GatewayEmbeddingError(
      `gateway embeddings failed (HTTP ${status}, code ${String(json?.code)})${msg ? `: ${msg}` : ''}`,
      status,
      Number.isFinite(code) ? code : undefined,
    );
  }

  const data = json?.info?.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new GatewayEmbeddingError(
      `gateway embeddings returned ${Array.isArray(data) ? data.length : 'no'} vectors, expected ${expected}`,
      status,
      code,
    );
  }

  const rows = data as Array<{ embedding?: unknown; index?: unknown }>;
  // Sort by `index` before mapping: the envelope does not promise request order.
  return [...rows]
    .sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0))
    .map((row) => {
      const v = row?.embedding;
      if (!Array.isArray(v) || v.length !== dimensions) {
        throw new GatewayEmbeddingError(
          `gateway embeddings returned a vector of length ${
            Array.isArray(v) ? v.length : 'n/a'
          }, expected ${dimensions}`,
          status,
          code,
        );
      }
      return Float32Array.from(v as number[]);
    });
}

/** Loopback hosts where a cleartext token cookie never leaves the machine. */
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/i;

/** One-shot warning when the token would cross a network unencrypted. */
function warnIfTokenTravelsInClear(base: string): void {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return; // Malformed baseUrl surfaces at request time, not here.
  }
  if (url.protocol === 'https:' || LOOPBACK.test(url.hostname)) return;
  console.warn(
    `GatewayEmbedder: ${url.host} is neither HTTPS nor loopback — the token cookie will be sent in cleartext.`,
  );
}
