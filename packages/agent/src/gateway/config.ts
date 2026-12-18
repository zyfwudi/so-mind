import type { CleanTextOptions } from '@so-memory/mem';
import {
  CHAT_ENV, CHAT_MODEL_ENV, CHAT_PROXY_PATH_ENV, CHAT_TIMEOUT_MS_ENV,
  EMBEDDER_ENV, EMBED_BASE_URL_ENV, EMBED_DIMENSIONS_ENV, EMBED_MODEL_ENV,
  EMBED_PROXY_PATH_ENV, EMBED_TIMEOUT_MS_ENV, EMBED_TOKEN_ENV,
  GATEWAY_BASE_URL_ENV, GATEWAY_PATH_ENV, GATEWAY_TOKEN_ENV,
  RERANKER_ENV, RERANK_MODEL_ENV, RERANK_PROXY_PATH_ENV, RERANK_TIMEOUT_MS_ENV,
  withProfile,
} from '../env.js';
import {
  GATEWAY_DEFAULT_BASE_URL, GATEWAY_DEFAULT_PATH, GATEWAY_PLACEHOLDER_TOKEN,
  GATEWAY_DEFAULT_MCP_PROXY_PATH, GATEWAY_DEFAULT_MODEL, GATEWAY_DEFAULT_DIMENSIONS,
  GATEWAY_DEFAULT_TIMEOUT_MS,
} from '../embedding/gateway.js';
import {
  CHAT_DEFAULT_PROXY_PATH, CHAT_DEFAULT_MODEL, CHAT_DEFAULT_TIMEOUT_MS,
  CHAT_DEFAULT_MAX_TOKENS,
} from '../chat/gateway.js';
import { RERANK_DEFAULT_PROXY_PATH, RERANK_DEFAULT_MODEL, RERANK_DEFAULT_TIMEOUT_MS } from '../rerank/gateway.js';
import type { ChatSettings } from '../chat/settings.js';

type Env = Record<string, string | undefined>;

export interface GatewayLaneConfig {
  /** Explicit opt-in/out; omitted lets environment and existing settings decide. */
  enabled?: boolean;
  /** Downstream route sent in mcp-proxy-path, not the relay's HTTP path. */
  proxyPath?: string;
  model?: string;
  timeoutMs?: number;
}

export interface GatewayChatConfig extends GatewayLaneConfig {
  maxTokens?: number;
}

export interface GatewayEmbeddingLaneConfig extends GatewayLaneConfig {
  dimensions?: number;
  batchSize?: number;
  concurrency?: number;
  retries?: number;
  retryDelayMs?: number;
  cleanText?: CleanTextOptions | false;
}

export type GatewayRerankConfig = GatewayLaneConfig;

/** Shared connection settings and per-lane overrides. Keep credentials in memory or env, not a persisted config. */
export interface GatewayConfig {
  baseUrl?: string;
  token?: string;
  relayPath?: string;
  chat?: GatewayChatConfig;
  embedding?: GatewayEmbeddingLaneConfig;
  rerank?: GatewayRerankConfig;
  /** Shared transport seam, useful for custom clients and tests. */
  fetch?: typeof fetch;
}

export const GATEWAY_BATCH_DEFAULTS = {
  batchSize: 32,
  concurrency: 8,
  retries: 2,
  retryDelayMs: 500,
} as const;

interface ResolvedLane {
  enabled: boolean;
  proxyPath: string;
  model: string;
  timeoutMs: number;
}

/** Contains the resolved credential: never log or persist this object. */
export interface ResolvedGatewayConfig {
  baseUrl: string;
  token: string;
  relayPath: string;
  fetch?: typeof fetch;
  chat: ResolvedLane & { maxTokens: number };
  embedding: ResolvedLane & {
    dimensions: number;
    batchSize: number;
    concurrency: number;
    retries: number;
    retryDelayMs: number;
    cleanText?: CleanTextOptions | false;
  };
  rerank: ResolvedLane;
}

function textValue(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

/** Warn using the setting name only, never its value. */
export function readGatewayPositiveInt(raw: string | undefined, key: string): number | undefined {
  if (!textValue(raw)) return undefined;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  console.warn(`${key} is not a positive integer — ignoring it.`);
  return undefined;
}

function enabled(setting: string | undefined, fallback = false): boolean {
  return textValue(setting)?.toLowerCase() === 'gateway' || (!textValue(setting) && fallback);
}

/**
 * Single source for environment/config resolution. Explicit config > canonical
 * env > legacy env > stored chat settings > defaults. Resolving is side-effect
 * free apart from warnings for invalid numeric env values; no network calls.
 */
export function resolveGatewayConfig(
  config: GatewayConfig = {},
  env: Env = process.env,
  storedChat?: ChatSettings,
): ResolvedGatewayConfig {
  const e = withProfile(env);
  const chat = config.chat;
  const embedding = config.embedding;
  const rerank = config.rerank;
  return {
    baseUrl: config.baseUrl ?? textValue(e[GATEWAY_BASE_URL_ENV]) ?? textValue(e[EMBED_BASE_URL_ENV]) ?? GATEWAY_DEFAULT_BASE_URL,
    token: config.token || e[GATEWAY_TOKEN_ENV] || e[EMBED_TOKEN_ENV] || GATEWAY_PLACEHOLDER_TOKEN,
    relayPath: config.relayPath ?? textValue(e[GATEWAY_PATH_ENV]) ?? GATEWAY_DEFAULT_PATH,
    ...(config.fetch ? { fetch: config.fetch } : {}),
    chat: {
      enabled: chat?.enabled ?? enabled(e[CHAT_ENV], storedChat?.enabled),
      proxyPath: chat?.proxyPath ?? textValue(e[CHAT_PROXY_PATH_ENV]) ?? CHAT_DEFAULT_PROXY_PATH,
      model: chat?.model ?? textValue(e[CHAT_MODEL_ENV]) ?? storedChat?.model ?? CHAT_DEFAULT_MODEL,
      timeoutMs: chat?.timeoutMs ?? readGatewayPositiveInt(e[CHAT_TIMEOUT_MS_ENV], CHAT_TIMEOUT_MS_ENV) ?? CHAT_DEFAULT_TIMEOUT_MS,
      maxTokens: chat?.maxTokens ?? storedChat?.maxTokens ?? CHAT_DEFAULT_MAX_TOKENS,
    },
    embedding: {
      enabled: embedding?.enabled ?? enabled(e[EMBEDDER_ENV]),
      proxyPath: embedding?.proxyPath ?? textValue(e[EMBED_PROXY_PATH_ENV]) ?? GATEWAY_DEFAULT_MCP_PROXY_PATH,
      model: embedding?.model ?? textValue(e[EMBED_MODEL_ENV]) ?? GATEWAY_DEFAULT_MODEL,
      dimensions: embedding?.dimensions ?? readGatewayPositiveInt(e[EMBED_DIMENSIONS_ENV], EMBED_DIMENSIONS_ENV) ?? GATEWAY_DEFAULT_DIMENSIONS,
      batchSize: embedding?.batchSize ?? GATEWAY_BATCH_DEFAULTS.batchSize,
      concurrency: embedding?.concurrency ?? GATEWAY_BATCH_DEFAULTS.concurrency,
      retries: embedding?.retries ?? GATEWAY_BATCH_DEFAULTS.retries,
      retryDelayMs: embedding?.retryDelayMs ?? GATEWAY_BATCH_DEFAULTS.retryDelayMs,
      cleanText: embedding?.cleanText,
      timeoutMs: embedding?.timeoutMs ?? readGatewayPositiveInt(e[EMBED_TIMEOUT_MS_ENV], EMBED_TIMEOUT_MS_ENV) ?? GATEWAY_DEFAULT_TIMEOUT_MS,
    },
    rerank: {
      enabled: rerank?.enabled ?? enabled(e[RERANKER_ENV]),
      proxyPath: rerank?.proxyPath ?? textValue(e[RERANK_PROXY_PATH_ENV]) ?? RERANK_DEFAULT_PROXY_PATH,
      model: rerank?.model ?? textValue(e[RERANK_MODEL_ENV]) ?? RERANK_DEFAULT_MODEL,
      timeoutMs: rerank?.timeoutMs ?? readGatewayPositiveInt(e[RERANK_TIMEOUT_MS_ENV], RERANK_TIMEOUT_MS_ENV) ?? RERANK_DEFAULT_TIMEOUT_MS,
    },
  };
}
