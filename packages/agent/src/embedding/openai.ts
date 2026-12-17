import {
  HttpEmbedder,
  type EmbedderResponse,
  type Embedder,
  type HttpEmbedderOptions,
} from '@so-memory/mem';

/**
 * Why this lives in the agent layer and not the kernel: OpenAI's wire format is
 * a specific protocol — `Authorization: Bearer`, `POST /v1/embeddings`, a
 * `dimensions` request field, and a `{data:[{embedding}]}` envelope. The kernel
 * owns transport only ({@link HttpEmbedder}: fetch, timeout, abort, body read);
 * every protocol decision belongs here, alongside the gateway adapter, where IO
 * and protocol concerns live.
 */
export interface OpenAIEmbedderOptions {
  /** A secret — never logged or echoed in errors. */
  apiKey: string;
  model?: string;
  dimensions?: number;
  baseUrl?: string;
  /**
   * Send the `dimensions` request field to shrink the output vector (MRL).
   * Leave unset to auto-detect: on by default for models known to support it
   * (OpenAI `text-embedding-3-*`, Qwen `text-embedding-v3/v4`). Set `true` to
   * force it for another compatible endpoint, or `false` to suppress it.
   */
  supportsDimensions?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Native output dimensionality of known models — used to default `dimensions`
 * so a caller need not restate it. Covers OpenAI plus the common Chinese cloud
 * models (Qwen `text-embedding-v3/v4`) reachable via an OpenAI-compatible
 * `baseUrl` (e.g. Aliyun DashScope compatible-mode).
 */
export const OPENAI_MODEL_DIMS: Record<string, number> = {
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
  'text-embedding-v3': 1024,
  'text-embedding-v4': 1024,
};

/** Models known to honour the `dimensions` request field (MRL down-projection). */
const DIMENSION_CAPABLE = new Set<string>([
  'text-embedding-3-small',
  'text-embedding-3-large',
  'text-embedding-v3',
  'text-embedding-v4',
]);

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com';
export const OPENAI_DEFAULT_MODEL = 'text-embedding-3-small';
const OPENAI_FALLBACK_DIMENSIONS = 1536;

/** Upper bound on how much of an error body we surface. */
const BODY_MAX_CHARS = 200;

/**
 * OpenAI-compatible embedding provider. Pure `fetch` — no SDK dependency.
 *
 * Self-hosted endpoints (Ollama, vLLM, Together, etc.) work via `baseUrl`.
 * If they return a non-standard vector length, pass `dimensions` explicitly.
 *
 * Chinese cloud models work the same way — no dedicated class. Point `baseUrl`
 * at the OpenAI-compatible endpoint and name the model, e.g. Qwen via DashScope:
 * `{ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode', model: 'text-embedding-v3', dimensions: 1024 }`.
 *
 * A provider with a bespoke auth header, path, or response envelope gets its own
 * adapter rather than an option here — see `GatewayEmbedder`.
 */
export function createOpenAIEmbedder(opts: OpenAIEmbedderOptions): Embedder {
  return new OpenAIEmbedder(opts);
}

/** @see createOpenAIEmbedder */
export class OpenAIEmbedder extends HttpEmbedder {
  constructor(opts: OpenAIEmbedderOptions) {
    super(buildHttpOptions(opts));
  }
}

/**
 * Resolve model/dimensions/baseUrl once, then close over them in `request` and
 * `parse`. A free function because both callbacks must be built before
 * `super()` runs.
 */
function buildHttpOptions(opts: OpenAIEmbedderOptions): HttpEmbedderOptions {
  if (!opts.apiKey) throw new Error('OpenAIEmbedder: apiKey is required');
  const model = opts.model ?? OPENAI_DEFAULT_MODEL;
  const dimensions = opts.dimensions ?? OPENAI_MODEL_DIMS[model] ?? OPENAI_FALLBACK_DIMENSIONS;
  const baseUrl = (opts.baseUrl ?? OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const sendDimensions = opts.supportsDimensions ?? DIMENSION_CAPABLE.has(model);

  return {
    name: 'openai',
    model,
    dimensions,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    request: (texts) => {
      const body: Record<string, unknown> = { model, input: texts };
      // Only when actually shrinking: restating the native size is a no-op that
      // some compatible endpoints reject.
      if (sendDimensions && OPENAI_MODEL_DIMS[model] !== dimensions) {
        body.dimensions = dimensions;
      }
      return {
        url: `${baseUrl}/v1/embeddings`,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${opts.apiKey}`,
        },
        body,
      };
    },
    parse: (res) => parseOpenAI(res, dimensions),
  };
}

/**
 * Unwrap `{data:[{embedding}]}`. Validates the status, the row count, and every
 * vector's length — a wrong-length vector would otherwise be written to the
 * vector store and corrupt scoring silently.
 */
function parseOpenAI({ status, raw, expected }: EmbedderResponse, dims: number): Float32Array[] {
  if (status < 200 || status >= 300) {
    throw new Error(`OpenAI embeddings failed (${status}): ${raw.slice(0, BODY_MAX_CHARS)}`);
  }
  let json: { data?: unknown };
  try {
    json = JSON.parse(raw) as { data?: unknown };
  } catch {
    throw new Error(`OpenAI embeddings returned a non-JSON body (HTTP ${status})`);
  }

  const data = json?.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new Error(
      `OpenAI embeddings returned ${
        Array.isArray(data) ? data.length : 'no'
      } vectors, expected ${expected}`,
    );
  }

  return (data as Array<{ embedding?: unknown }>).map((row) => {
    const v = row?.embedding;
    if (!Array.isArray(v) || v.length !== dims) {
      throw new Error(
        `OpenAI embeddings returned a vector of length ${
          Array.isArray(v) ? v.length : 'n/a'
        }, expected ${dims}`,
      );
    }
    return Float32Array.from(v as number[]);
  });
}
