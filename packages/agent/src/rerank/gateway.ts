import type { Reranker, RerankerOptions, ScoredDoc } from '@so-memory/mem';
import {
  GATEWAY_DEFAULT_BASE_URL,
  GATEWAY_DEFAULT_PATH,
  GATEWAY_PLACEHOLDER_TOKEN,
} from '../embedding/gateway.js';

/**
 * Cross-encoder rerank through the same internal relay the embedder uses
 * (`/rest` + `mcp-proxy-path` + `token` cookie). Lives in the agent layer for the
 * same reason `GatewayEmbedder` does: the relay protocol is proprietary and the
 * kernel stays free of it. The kernel only sees the `Reranker` interface.
 */
export const RERANK_DEFAULT_PROXY_PATH = '/v1/rerank';
export const RERANK_DEFAULT_MODEL = 'rerank-v3-5';
export const RERANK_DEFAULT_TIMEOUT_MS = 15_000;
export const RERANK_DEFAULT_MAX_CANDIDATES = 20;
/** Per-document cap; a long chunk would otherwise blow the model's input limit. */
export const RERANK_DEFAULT_MAX_DOC_CHARS = 4_000;
const COOLDOWN_MS = 30_000;
const MSG_MAX_CHARS = 200;

export interface GatewayRerankerOptions {
  /** Value of the `token` cookie; defaults to the relay-substituted placeholder. A secret. */
  token?: string;
  baseUrl?: string;
  path?: string;
  /** Downstream route sent as `mcp-proxy-path`. */
  proxyPath?: string;
  model?: string;
  timeoutMs?: number;
  /** Candidates sent to the model; the rest keep their fused order after them. */
  maxCandidates?: number;
  maxDocChars?: number;
  /** Silence window after a failure. Default 30s. */
  cooldownMs?: number;
  onDegrade?: (info: { error: Error; until: number }) => void;
  now?: () => number;
  /** Injection seam for tests. */
  fetch?: typeof fetch;
}

/** Rerank transport/protocol failure. Message never carries headers or the body. */
export class GatewayRerankError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'GatewayRerankError';
    this.status = status;
  }
}

interface RerankRow {
  index?: unknown;
  relevance_score?: unknown;
}

export class GatewayReranker<M extends Record<string, unknown> = Record<string, unknown>>
  implements Reranker<M>
{
  readonly name = 'gateway-rerank';
  private readonly endpoint: string;
  private readonly token: string;
  private readonly proxyPath: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxCandidates: number;
  private readonly maxDocChars: number;
  private readonly cooldownMs: number;
  private readonly onDegrade: (info: { error: Error; until: number }) => void;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private parkedUntil = 0;

  constructor(opts: GatewayRerankerOptions = {}) {
    const base = (opts.baseUrl ?? GATEWAY_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const path = opts.path ?? GATEWAY_DEFAULT_PATH;
    this.endpoint = `${base}${path.startsWith('/') ? path : `/${path}`}`;
    this.token = opts.token || GATEWAY_PLACEHOLDER_TOKEN;
    this.proxyPath = opts.proxyPath ?? RERANK_DEFAULT_PROXY_PATH;
    this.model = opts.model ?? RERANK_DEFAULT_MODEL;
    this.timeoutMs = opts.timeoutMs ?? RERANK_DEFAULT_TIMEOUT_MS;
    this.maxCandidates = opts.maxCandidates ?? RERANK_DEFAULT_MAX_CANDIDATES;
    this.maxDocChars = opts.maxDocChars ?? RERANK_DEFAULT_MAX_DOC_CHARS;
    this.cooldownMs = opts.cooldownMs ?? COOLDOWN_MS;
    this.onDegrade =
      opts.onDegrade ??
      ((i) =>
        console.warn(
          `GatewayReranker: ${i.error.message} — keeping fused order until ${new Date(i.until).toISOString()}`,
        ));
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async compress(
    docs: ScoredDoc<M>[],
    query: string,
    opts: RerankerOptions = {},
  ): Promise<ScoredDoc<M>[]> {
    if (docs.length <= 1 || !query.trim() || this.now() < this.parkedUntil) {
      return finish(docs, opts);
    }
    const pool = docs.slice(0, this.maxCandidates);
    const tail = docs.slice(this.maxCandidates);
    try {
      const rows = await this.call(
        query,
        pool.map((d) => d.doc.pageContent.slice(0, this.maxDocChars)),
      );
      const scored = new Map<number, number>();
      for (const r of rows) scored.set(r.index, r.score);
      const reranked = pool
        .map((d, i) => ({ d, i, s: scored.get(i) }))
        // A candidate the model dropped sorts after every scored one, in fused order.
        .sort((a, b) => (b.s ?? -Infinity) - (a.s ?? -Infinity) || a.i - b.i)
        .map(({ d, s }) => (s === undefined ? d : { doc: d.doc, score: s }));
      return finish([...reranked, ...tail], opts);
    } catch (err) {
      // Reranking is an enhancement: a dead relay must never fail recall.
      const error = err instanceof Error ? err : new Error(String(err));
      this.parkedUntil = this.now() + this.cooldownMs;
      this.onDegrade({ error, until: this.parkedUntil });
      return finish(docs, opts);
    }
  }

  private async call(
    query: string,
    documents: string[],
  ): Promise<Array<{ index: number; score: number }>> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    let raw: string;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'mcp-proxy-path': this.proxyPath,
          cookie: `token=${this.token}`,
        },
        body: JSON.stringify({
          model: this.model,
          query,
          documents,
          top_n: documents.length,
        }),
      });
      raw = await res.text();
    } catch (err) {
      const aborted = ctrl.signal.aborted;
      throw new GatewayRerankError(
        aborted
          ? `gateway rerank timed out after ${this.timeoutMs}ms`
          : `gateway rerank unreachable (${err instanceof Error ? err.name : 'error'})`,
      );
    } finally {
      clearTimeout(timer);
    }
    return parseRerank(res.status, raw, documents.length);
  }
}

/** Accepts both the bare `{results}` body and the relay's `{code, info:{...}}` envelope. */
function parseRerank(
  status: number,
  raw: string,
  expected: number,
): Array<{ index: number; score: number }> {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new GatewayRerankError(`gateway rerank returned a non-JSON body (HTTP ${status})`, status);
  }
  const info = (json?.info ?? undefined) as Record<string, unknown> | undefined;
  const code = json?.code === undefined ? undefined : Number(json.code);
  if (status < 200 || status >= 300 || (code !== undefined && code !== 200)) {
    const msg = String(json?.msg ?? '').slice(0, MSG_MAX_CHARS);
    throw new GatewayRerankError(
      `gateway rerank failed (HTTP ${status}${code !== undefined ? `, code ${String(json.code)}` : ''})${msg ? `: ${msg}` : ''}`,
      status,
    );
  }
  const results = (json.results ??
    info?.results ??
    (info?.data as Record<string, unknown> | undefined)?.results) as RerankRow[] | undefined;
  if (!Array.isArray(results)) {
    throw new GatewayRerankError('gateway rerank returned no results', status);
  }
  const out: Array<{ index: number; score: number }> = [];
  for (const r of results) {
    const index = Number(r?.index);
    const score = Number(r?.relevance_score);
    // An out-of-range index would silently mis-assign a score to the wrong doc.
    if (!Number.isInteger(index) || index < 0 || index >= expected || !Number.isFinite(score)) {
      throw new GatewayRerankError('gateway rerank returned a malformed result row', status);
    }
    out.push({ index, score });
  }
  return out;
}

function finish<M extends Record<string, unknown>>(
  docs: ScoredDoc<M>[],
  opts: RerankerOptions,
): ScoredDoc<M>[] {
  let out = docs;
  if (opts.threshold !== undefined) out = out.filter((d) => d.score >= opts.threshold!);
  if (opts.topK !== undefined) out = out.slice(0, opts.topK);
  return out;
}
