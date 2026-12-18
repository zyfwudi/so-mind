import {
  GATEWAY_DEFAULT_BASE_URL,
  GATEWAY_DEFAULT_PATH,
  GATEWAY_PLACEHOLDER_TOKEN,
} from '../embedding/gateway.js';
import { ChatTruncatedError, type ChatMessage, type ChatModel } from './types.js';

/**
 * Chat completion through the same internal relay the embedder and reranker use
 * (`/rest` + `mcp-proxy-path` + `token` cookie). The backend route in front of it
 * speaks the Anthropic messages protocol, so this adapter maps the agent's
 * `ChatMessage[]` onto `{ system, messages }` and reads the text blocks back.
 * Lives in the agent layer for the same reason the other two do: the relay
 * protocol is proprietary and the kernel never sees an LLM.
 */
export const CHAT_DEFAULT_PROXY_PATH = '/v1/messages';
export const CHAT_DEFAULT_MODEL = 'deepseek-v4.1-flash';
/** Output ceiling, not a target: thinking blocks count against it and a cut-off JSON reply fails to parse. */
export const CHAT_DEFAULT_MAX_TOKENS = 4096;
/** LLM calls are slower than embeddings; 60s is "slow but alive". */
export const CHAT_DEFAULT_TIMEOUT_MS = 60_000;
/** Names this caller in the gateway's usage accounting. */
export const CHAT_DEFAULT_SUBSOURCE = 'so-memory';
const MSG_MAX_CHARS = 200;

export interface GatewayChatModelOptions {
  /** Value of the `token` cookie; defaults to the relay-substituted placeholder. A secret. */
  token?: string;
  baseUrl?: string;
  path?: string;
  /** Downstream route sent as `mcp-proxy-path`. */
  proxyPath?: string;
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Business-module label for the gateway's usage accounting. */
  subsource?: string;
  /** Receives a one-line notice when a reply hit `max_tokens`. Never carries prompt or reply text. */
  log?: (msg: string) => void;
  /** Injection seam for tests. */
  fetch?: typeof fetch;
}

/** Transport or protocol failure. The message never carries headers or the request body. */
export class GatewayChatError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'GatewayChatError';
    this.status = status;
  }
}

interface MessageBlock {
  type?: unknown;
  text?: unknown;
}

interface ParsedChat {
  text: string;
  /** The gateway's `stop_reason`, when it sent one. */
  stopReason: string | undefined;
}

/** Relay answers either bare (the backend returns the gateway body) or inside `{code, info}`. */
interface ChatEnvelope {
  code?: unknown;
  msg?: unknown;
  info?: unknown;
  content?: unknown;
  error?: unknown;
}

export class GatewayChatModel implements ChatModel {
  readonly name = 'gateway';
  readonly model: string;
  private readonly endpoint: string;
  private readonly token: string;
  private readonly proxyPath: string;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly subsource: string;
  private readonly fetchImpl: typeof fetch;
  private readonly log: ((msg: string) => void) | undefined;

  constructor(opts: GatewayChatModelOptions = {}) {
    const base = (opts.baseUrl ?? GATEWAY_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const path = opts.path ?? GATEWAY_DEFAULT_PATH;
    this.endpoint = `${base}${path.startsWith('/') ? path : `/${path}`}`;
    this.token = opts.token || GATEWAY_PLACEHOLDER_TOKEN;
    this.proxyPath = opts.proxyPath ?? CHAT_DEFAULT_PROXY_PATH;
    this.model = opts.model ?? CHAT_DEFAULT_MODEL;
    this.maxTokens = opts.maxTokens ?? CHAT_DEFAULT_MAX_TOKENS;
    this.timeoutMs = opts.timeoutMs ?? CHAT_DEFAULT_TIMEOUT_MS;
    this.subsource = opts.subsource ?? CHAT_DEFAULT_SUBSOURCE;
    this.fetchImpl = opts.fetch ?? fetch;
    this.log = opts.log;
  }

  async complete(
    messages: ChatMessage[],
    opts: {
      temperature?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      failOnTruncate?: boolean;
    } = {},
  ): Promise<string> {
    // The protocol keeps the system prompt out of `messages`; several system turns join in order.
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const turns = messages.filter((m) => m.role !== 'system');
    if (turns.length === 0) throw new GatewayChatError('chat needs at least one user message');

    const body: Record<string, unknown> = {
      model: this.model,
      // A task's own cap never lifts the configured global ceiling.
      max_tokens: Math.min(opts.maxTokens ?? this.maxTokens, this.maxTokens),
      messages: turns.map((m) => ({ role: m.role, content: m.content })),
    };
    if (system) body.system = system;
    if (typeof opts.temperature === 'number') body.temperature = opts.temperature;

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    const onAbort = () => ctl.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) ctl.abort();

    let status: number;
    let raw: string;
    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          // The relay reads the real route here and swaps the cookie for the caller's ulp_token.
          'mcp-proxy-path': this.proxyPath,
          'x-llm-subsource': this.subsource,
          cookie: `token=${this.token}`,
        },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      status = res.status;
      raw = await res.text();
    } catch (err) {
      const aborted = (err as { name?: string })?.name === 'AbortError';
      // Only the error class: a fetch error can echo the URL or headers.
      throw new GatewayChatError(
        aborted ? `gateway chat timed out or was aborted` : `gateway chat request failed`,
      );
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
    const parsed = parseChat(status, raw);
    if (parsed.stopReason === 'max_tokens') {
      // A cut-off JSON reply makes the extractor degrade quietly; this makes it visible.
      this.log?.(`gateway chat hit max_tokens (${body.max_tokens}) on model ${this.model}`);
      if (opts.failOnTruncate) throw new ChatTruncatedError(Number(body.max_tokens));
    }
    return parsed.text;
  }
}

function parseChat(status: number, raw: string): ParsedChat {
  let json: ChatEnvelope;
  try {
    json = JSON.parse(raw) as ChatEnvelope;
  } catch {
    throw new GatewayChatError(`gateway chat returned a non-JSON body (HTTP ${status})`, status);
  }
  // Unwrap `{ code, info }` when the relay wraps; accept a bare message too.
  const wrapped = json?.info && typeof json.info === 'object';
  const msg = (wrapped ? json.info : json) as ChatEnvelope;
  const code = Number(json?.code);
  const envelopeFailed = wrapped && Number.isFinite(code) && code !== 200;
  if (status < 200 || status >= 300 || envelopeFailed) {
    const detail = String(json?.msg ?? '').slice(0, MSG_MAX_CHARS);
    throw new GatewayChatError(
      `gateway chat failed (HTTP ${status}${Number.isFinite(code) ? `, code ${code}` : ''})${detail ? `: ${detail}` : ''}`,
      status,
    );
  }
  const blocks = msg?.content;
  if (!Array.isArray(blocks)) {
    throw new GatewayChatError('gateway chat returned no content blocks', status);
  }
  // Thinking blocks and tool use are not part of the answer: only text blocks count.
  const text = (blocks as MessageBlock[])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('');
  const stop = (msg as { stop_reason?: unknown }).stop_reason;
  return { text, stopReason: typeof stop === 'string' ? stop : undefined };
}
