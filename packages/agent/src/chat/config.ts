import { CHAT_ENV, CHAT_MODEL_ENV, withProfile } from '../env.js';
import { resolveGatewayConfig, type GatewayConfig } from '../gateway/config.js';
import { GatewayChatModel } from './gateway.js';
import { type ChatSettings, CHAT_SETTINGS_DEFAULTS } from './settings.js';
import type { ChatModel } from './types.js';

type Env = Record<string, string | undefined>;

/**
 * Normalise a chat-model option into a concrete `ChatModel` or `undefined`.
 *
 * Unlike `resolveEmbedder` there is **no config→instance construction** here: a
 * concrete `ChatModel` is injected by the shell (the proxy *is* an LLM proxy and
 * reuses its upstream client). The one built-in is the internal gateway, which
 * is chosen by {@link resolveChat}, never by this function:
 *   - `false` / omitted → `undefined` (no chat → deterministic degrade).
 *   - a `ChatModel` instance → used verbatim.
 */
export function resolveChatModel(chat?: false | ChatModel): ChatModel | undefined {
  return chat ? chat : undefined;
}

/** What the environment pins; a pinned field cannot be changed from the panel. */
export interface ChatEnvLocks {
  enabled: boolean;
  model: boolean;
}

function locksOf(e: Env): ChatEnvLocks {
  return {
    enabled: (e[CHAT_ENV] ?? '').trim() !== '',
    model: (e[CHAT_MODEL_ENV] ?? '').trim() !== '',
  };
}

// `withProfile` fills `SO_MEMORY_CHAT` from `SO_MEMORY_PROFILE`, so a profile pins the switch
// the same way setting the variable by hand does.
export function chatEnvLocks(env: Env = process.env): ChatEnvLocks {
  return locksOf(withProfile(env));
}

/** Settings after the environment has overridden the stored ones. */
export function effectiveChatSettings(
  stored: ChatSettings = CHAT_SETTINGS_DEFAULTS,
  env: Env = process.env,
  gateway?: GatewayConfig,
): ChatSettings {
  const { chat } = resolveGatewayConfig(gateway, env, stored);
  return { enabled: chat.enabled, model: chat.model, maxTokens: chat.maxTokens };
}

/** Build a gateway chat model, or undefined when distillation is disabled. */
export function resolveChat(
  stored: ChatSettings = CHAT_SETTINGS_DEFAULTS,
  env: Env = process.env,
  log?: (msg: string) => void,
  gateway?: GatewayConfig,
): ChatModel | undefined {
  const c = resolveGatewayConfig(gateway, env, stored);
  if (!c.chat.enabled) return undefined;
  return new GatewayChatModel({
    token: c.token,
    baseUrl: c.baseUrl,
    path: c.relayPath,
    proxyPath: c.chat.proxyPath,
    model: c.chat.model,
    maxTokens: c.chat.maxTokens,
    timeoutMs: c.chat.timeoutMs,
    ...(c.fetch ? { fetch: c.fetch } : {}),
    ...(log ? { log } : {}),
  });
}

/**
 * Environment-only variant, kept for callers that have no store directory.
 * `SO_MEMORY_CHAT=gateway` turns the gateway chat model on; unset or anything
 * else is off.
 */
export function resolveChatFromEnv(env: Env = process.env, gateway?: GatewayConfig): ChatModel | undefined {
  return resolveChat(CHAT_SETTINGS_DEFAULTS, env, undefined, gateway);
}
