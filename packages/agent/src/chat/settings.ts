import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_DEFAULT_MAX_TOKENS, CHAT_DEFAULT_MODEL } from './gateway.js';

/**
 * Panel-editable chat settings, kept in `<store dir>/config.json` under `chat`.
 * Environment variables still win (see `resolveChat`), so scripts and CI can pin a
 * value; the file exists so the panel has somewhere to write. It never holds the
 * relay token: that stays in the environment or the relay placeholder.
 */
export const CONFIG_FILENAME = 'config.json' as const;
/** `max_tokens` bounds: the backend route caps at 8192; below 256 a JSON answer rarely fits. */
export const CHAT_MAX_TOKENS_MIN = 256;
export const CHAT_MAX_TOKENS_MAX = 8192;
const MODEL_MAX_CHARS = 128;

export interface ChatSettings {
  enabled: boolean;
  model: string;
  /** Global ceiling for one completion; each task also has its own smaller cap. */
  maxTokens: number;
}

export const CHAT_SETTINGS_DEFAULTS: ChatSettings = {
  enabled: false,
  model: CHAT_DEFAULT_MODEL,
  maxTokens: CHAT_DEFAULT_MAX_TOKENS,
};

/**
 * Per-task output caps. Distillation answers are strict JSON, so a truncated reply
 * fails to parse and the extractor silently degrades; these sit well above the
 * expected output. The effective limit is the smaller of this and the global value.
 */
export const CHAT_TASK_MAX_TOKENS = {
  // Title, summary and up to FACT_MAX_PER_BATCH facts in one reply. A thinking model spends much of
  // this on reasoning the reply never shows, so a lower limit cut real replies off mid-JSON.
  facts: 4096,
  beliefs: 2048,
  persona: 2048,
  project: 2048,
  // Up to LESSON_MAX_PER_RUN lessons read from LESSON_INPUT_MAX_FACTS facts; at 2048 a thinking
  // model ran out mid-JSON on a real 60-fact batch, so no lesson was ever written.
  reflection: 4096,
  entities: 2048,
} as const;
export type ChatTask = keyof typeof CHAT_TASK_MAX_TOKENS;

export class ChatSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatSettingsError';
  }
}

export function chatSettingsPath(storeDir: string): string {
  return join(storeDir, CONFIG_FILENAME);
}

function validModel(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= MODEL_MAX_CHARS;
}

function validMaxTokens(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= CHAT_MAX_TOKENS_MIN &&
    v <= CHAT_MAX_TOKENS_MAX
  );
}

/** Strict validation for writes: every field is required and checked. */
export function parseChatSettings(input: unknown): ChatSettings {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ChatSettingsError('chat settings must be a JSON object');
  }
  const o = input as Record<string, unknown>;
  if (typeof o.enabled !== 'boolean') throw new ChatSettingsError('enabled must be true or false');
  if (!validModel(o.model)) {
    throw new ChatSettingsError(
      `model must be a non-empty string of at most ${MODEL_MAX_CHARS} characters`,
    );
  }
  if (!validMaxTokens(o.maxTokens)) {
    throw new ChatSettingsError(
      `maxTokens must be an integer from ${CHAT_MAX_TOKENS_MIN} to ${CHAT_MAX_TOKENS_MAX}`,
    );
  }
  return { enabled: o.enabled, model: o.model.trim(), maxTokens: o.maxTokens };
}

function readConfigObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Lenient read for shells: a missing, unreadable or half-valid file falls back
 * field by field, because a hook must never fail over a settings typo.
 */
export function readChatSettings(storeDir: string): ChatSettings {
  const section = readConfigObject(chatSettingsPath(storeDir)).chat;
  const o =
    typeof section === 'object' && section !== null ? (section as Record<string, unknown>) : {};
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : CHAT_SETTINGS_DEFAULTS.enabled,
    model: validModel(o.model) ? o.model.trim() : CHAT_SETTINGS_DEFAULTS.model,
    maxTokens: validMaxTokens(o.maxTokens) ? o.maxTokens : CHAT_SETTINGS_DEFAULTS.maxTokens,
  };
}

/**
 * Replace the `chat` section and keep any other keys already in the file. The
 * write goes through a temp file and a rename, so a concurrent reader sees the old
 * or the new file, never half of one.
 */
export function writeChatSettings(storeDir: string, settings: ChatSettings): void {
  const file = chatSettingsPath(storeDir);
  const next = { ...readConfigObject(file), chat: settings };
  mkdirSync(storeDir, { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
