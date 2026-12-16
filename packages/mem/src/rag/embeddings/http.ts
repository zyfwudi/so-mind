import type { Embedder } from './types.js';

/** What the kernel sends; built by the caller's {@link HttpEmbedderOptions.request}. */
export interface EmbedderRequest {
  url: string;
  headers: Record<string, string>;
  /** Serialised as JSON. */
  body: unknown;
  method?: string;
}

/** Everything a `parse` implementation needs to validate one response. */
export interface EmbedderResponse {
  status: number;
  /** Raw body text. Read inside the timeout budget, so a stalled stream aborts. */
  raw: string;
  /** Number of texts in the request — lets `parse` assert the row count. */
  expected: number;
}

export interface HttpEmbedderOptions {
  /** Reported provider name, e.g. `'openai'`. */
  name: string;
  model?: string;
  dimensions: number;
  /** Build the HTTP request for a batch of texts. Protocol lives here. */
  request(texts: string[]): EmbedderRequest;
  /** Turn one response into vectors, or throw. Envelope shape lives here. */
  parse(res: EmbedderResponse): Float32Array[];
  timeoutMs?: number;
  /** Injection seam for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Transport failure from an embedding backend (unreachable, timeout, non-2xx
 * status). Carries only `name` + `message` so callers can distinguish "the
 * vector arm is down" from a caller bug and degrade to vectorless. The
 * message never includes headers or the request body — they hold credentials.
 */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingError';
  }
}

/**
 * Transport-only embedder: issues the request, enforces a timeout, reads the
 * body, and hands `(status, raw)` to the caller's `parse`.
 *
 * Deliberately protocol-agnostic. Auth headers, paths, request field names and
 * response envelopes differ per vendor and are IO/protocol concerns, so they
 * are injected as `request`/`parse` rather than hardcoded here — that keeps the
 * kernel free of any specific provider while still giving every provider the
 * same abort, timeout and error-shaping behaviour. Concrete providers live in
 * `@so-memory/agent`'s `src/embedding/`.
 *
 * Fields are TS-`private` rather than `#private` on purpose: `withBatching` /
 * `withInputCleaning` wrap via `Object.create(provider)`, through which `#`
 * fields are inaccessible.
 *
 * Carries no retry logic — compose with {@link withBatching} so retries are
 * configured in one place instead of stacking.
 */
export class HttpEmbedder implements Embedder {
  readonly name: string;
  readonly model: string | undefined;
  readonly dimensions: number;
  private readonly buildRequest: (texts: string[]) => EmbedderRequest;
  private readonly parseResponse: (res: EmbedderResponse) => Float32Array[];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpEmbedderOptions) {
    this.name = opts.name;
    this.model = opts.model;
    this.dimensions = opts.dimensions;
    this.buildRequest = opts.request;
    this.parseResponse = opts.parse;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    if (!this.fetchImpl) {
      throw new Error(`${opts.name}: global fetch is not available; pass \`fetch\` in options`);
    }
  }

  async embedQuery(text: string): Promise<Float32Array> {
    const [v] = await this.embedDocuments([text]);
    return v;
  }

  async embedDocuments(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const req = this.buildRequest(texts);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let status: number;
    let raw: string;
    try {
      const res = await this.fetchImpl(req.url, {
        method: req.method ?? 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: controller.signal,
      });
      status = res.status;
      // Body read stays inside the timer: a stalled stream hangs just as long.
      raw = await res.text();
    } catch (err) {
      const e = err as { name?: string; message?: string };
      const reason =
        e?.name === 'AbortError'
          ? `timed out after ${this.timeoutMs}ms`
          : (e?.message ?? 'unknown');
      throw new EmbeddingError(`${this.name} embeddings request failed: ${reason}`);
    } finally {
      clearTimeout(timer);
    }

    // Outside the catch on purpose: a `parse` failure is the provider's own
    // typed error and must surface verbatim, not be rewrapped as a transport
    // fault. Headers and body never reach an error message here — they hold
    // the credential.
    return this.parseResponse({ status, raw, expected: texts.length });
  }
}
