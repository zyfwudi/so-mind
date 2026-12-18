import type { Reranker } from '@so-memory/mem';
import { resolveGatewayConfig, type GatewayConfig } from '../gateway/config.js';
import { GatewayReranker } from './gateway.js';

/** Gateway reranking remains opt-in (config or SO_MEMORY_RERANKER). */
export function resolveRerankerFromEnv<M extends Record<string, unknown>>(
  env: Record<string, string | undefined> = process.env,
  gateway?: GatewayConfig,
): Reranker<M> | undefined {
  const c = resolveGatewayConfig(gateway, env);
  if (!c.rerank.enabled) return undefined;
  return new GatewayReranker<M>({
    token: c.token,
    baseUrl: c.baseUrl,
    path: c.relayPath,
    proxyPath: c.rerank.proxyPath,
    model: c.rerank.model,
    timeoutMs: c.rerank.timeoutMs,
    ...(c.fetch ? { fetch: c.fetch } : {}),
  });
}
