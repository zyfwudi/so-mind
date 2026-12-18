import {
  CHAT_ENV,
  CHAT_MODEL_ENV,
  CHAT_PROXY_PATH_ENV,
  GATEWAY_PATH_ENV,
  EMBED_BASE_URL_ENV,
  EMBED_TOKEN_ENV,
  withProfile,
} from '../env.js';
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
): ChatSettings {
  const e = withProfile(env);
  const locks = locksOf(e);
  return {
    // `SO_MEMORY_CHAT` set to anything but `gateway` is an explicit "off".
    enabled: locks.enabled
      ? (e[CHAT_ENV] ?? '').trim().toLowerCase() === 'gateway'
      : stored.enabled,
    model: locks.model ? (e[CHAT_MODEL_ENV] ?? '').trim() : stored.model,
    maxTokens: stored.maxTokens,
  };
}

/**
 * Build the gateway chat model from stored settings and the environment
 * (precedence: environment, then stored settings, then defaults). Returns
 * `undefined` when distillation is off, so a store never calls a model unless asked.
 * The relay token and origin come from the environment only.
 */
export function resolveChat(
  stored: ChatSettings = CHAT_SETTINGS_DEFAULTS,
  env: Env = process.env,
  log?: (msg: string) => void,
): ChatModel | undefined {
  const s = effectiveChatSettings(stored, env);
  if (!s.enabled) return undefined;
  const token = env[EMBED_TOKEN_ENV];
  const baseUrl = env[EMBED_BASE_URL_ENV];
  const path = env[GATEWAY_PATH_ENV]?.trim();
  const proxyPath = env[CHAT_PROXY_PATH_ENV]?.trim();
  return new GatewayChatModel({
    ...(token ? { token } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(path ? { path } : {}),
    ...(proxyPath ? { proxyPath } : {}),
    model: s.model,
    maxTokens: s.maxTokens,
    ...(log ? { log } : {}),
  });
}

/**
 * Environment-only variant, kept for callers that have no store directory.
 * `SO_MEMORY_CHAT=gateway` turns the gateway chat model on; unset or anything
 * else is off.
 */
export function resolveChatFromEnv(env: Env = process.env): ChatModel | undefined {
  return resolveChat(CHAT_SETTINGS_DEFAULTS, env);
}
