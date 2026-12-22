import { embedderChoiceFromEnv, openProjectMemory } from '@so-mind/agent';
import type {
  AgentMemory,
  EmbedderChoice,
  EmbeddingConfig,
  GatewayEmbeddingConfig,
} from '@so-mind/agent';

/**
 * Embedder selection for the proxy. Default is the **vectorless lane**: FTS
 * (BM25) + graph + lesson + ranker + forget all stay live with zero native
 * deps, no network, no API key, and instant startup. The right default for an
 * always-available local memory proxy.
 *
 * Semantic vector search is an opt-in upgrade via `SO_MIND_EMBEDDER`:
 *   - `openai`  — the kernel's standard OpenAI-compatible provider (`OPENAI_API_KEY`).
 *   - `gateway` — the internal embedding relay, which injects the token cookie
 *     itself (optional `SO_MIND_EMBED_BASE_URL` / `_MODEL` / `_DIMENSIONS`;
 *     `SO_MIND_EMBED_TOKEN` only when the relay does not substitute
 *     `{{ulp_token}}`). This lane never degrades.
 * The OpenAI lane degrades back to vectorless when its key is missing.
 * Mirrors `@so-mind/claude-code`'s open.ts so every shell shares one policy.
 */
export type { EmbedderChoice };

/** Resolve the embedder from env (`SO_MIND_EMBEDDER`, else `SO_MIND_PROFILE`), defaulting vectorless. */
export function resolveEmbedder(): EmbedderChoice {
  return embedderChoiceFromEnv();
}

export interface OpenOptions {
  /** Working directory the identity/store path derive from. Default process.cwd(). */
  cwd?: string;
  /** `'global'` (default) or `'project'`. */
  storage?: 'global' | 'project';
}

export interface Opened {
  agent: AgentMemory;
  agentId: string;
  dbPath: string;
  /** Whether the vector arm is live; when false, recall must gate it off. */
  vectorEnabled: boolean;
}

/**
 * Open the batteries-included agent memory. Thin wrapper over the agent
 * facade's `openProjectMemory` so the proxy shares one entry point and never
 * re-implements store assembly here (the "brain" lives in @so-mind/agent).
 */
export async function open(opts: OpenOptions = {}): Promise<Opened> {
  const choice = resolveEmbedder();
  // Each lane is passed as a config object so the facade owns credential
  // resolution (and the degrade-to-vectorless decision) in one place:
  // 'openai' → `{}` lets it detect the key; 'gateway' → the gateway provider;
  // `false` → the explicit vectorless lane.
  const embedding: false | EmbeddingConfig | GatewayEmbeddingConfig =
    choice === 'gateway' ? { provider: 'gateway' } : choice === 'openai' ? {} : false;
  const { agent, managed, agentId, dbPath } = await openProjectMemory({
    embedding,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.storage ? { storage: opts.storage } : {}),
  });
  // Read the vector arm's status from the assembled handle rather than
  // re-deriving it: detection may have degraded to the vectorless lane (no API
  // key → no download), which the raw choice alone wouldn't catch.
  return { agent, agentId, dbPath, vectorEnabled: managed.vectorEnabled };
}
