import type { Reranker } from '@so-memory/mem';
import {
  EMBED_BASE_URL_ENV,
  EMBED_TOKEN_ENV,
  GATEWAY_PATH_ENV,
  RERANK_PROXY_PATH_ENV,
  RERANKER_ENV,
} from '../env.js';
import { GatewayReranker } from './gateway.js';

/** `SO_MEMORY_RERANKER=gateway` turns the rerank lane on; unset/anything else = off. */
export function resolveRerankerFromEnv<M extends Record<string, unknown>>(
  env: Record<string, string | undefined> = process.env,
): Reranker<M> | undefined {
  if ((env[RERANKER_ENV] ?? '').trim().toLowerCase() !== 'gateway') return undefined;
  const token = env[EMBED_TOKEN_ENV];
  const baseUrl = env[EMBED_BASE_URL_ENV];
  const path = env[GATEWAY_PATH_ENV]?.trim();
  const proxyPath = env[RERANK_PROXY_PATH_ENV]?.trim();
  return new GatewayReranker<M>({
    ...(token ? { token } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(path ? { path } : {}),
    ...(proxyPath ? { proxyPath } : {}),
  });
}
