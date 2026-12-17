import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * How the two durable kinds of memory reach an agent: `inject` puts the whole text in the context
 * on every turn, `recall` leaves it to the query to find it like any other memory.
 *
 * Kept in `<store dir>/config.json` under `injection`, beside the chat settings, so the shells
 * (a hook is a fresh process per event), the proxy and the panel all read the same file.
 */
export type InjectionMode = 'inject' | 'recall';

export interface InjectionSettings {
  /** The distilled persona and any profile pinned by the person. */
  persona: InjectionMode;
  /** The description of the project the caller is working in. Another project's never counts. */
  project: InjectionMode;
}

/** Both default to `inject`: who you are and what the project is are not things a query finds. */
export const INJECTION_DEFAULTS: InjectionSettings = { persona: 'inject', project: 'inject' };

export class InjectionSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InjectionSettingsError';
  }
}

const CONFIG_FILENAME = 'config.json';
const configPath = (storeDir: string) => join(storeDir, CONFIG_FILENAME);

const isMode = (v: unknown): v is InjectionMode => v === 'inject' || v === 'recall';

/** Strict validation for writes: both fields are required and checked. */
export function parseInjectionSettings(input: unknown): InjectionSettings {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new InjectionSettingsError('injection settings must be a JSON object');
  }
  const o = input as Record<string, unknown>;
  if (!isMode(o.persona)) throw new InjectionSettingsError('persona must be "inject" or "recall"');
  if (!isMode(o.project)) throw new InjectionSettingsError('project must be "inject" or "recall"');
  return { persona: o.persona, project: o.project };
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

/** Lenient read for shells: a missing or half-valid file falls back field by field. */
export function readInjectionSettings(storeDir: string): InjectionSettings {
  const section = readConfigObject(configPath(storeDir)).injection;
  const o =
    typeof section === 'object' && section !== null ? (section as Record<string, unknown>) : {};
  return {
    persona: isMode(o.persona) ? o.persona : INJECTION_DEFAULTS.persona,
    project: isMode(o.project) ? o.project : INJECTION_DEFAULTS.project,
  };
}

/** Replace the `injection` section and keep the other keys. Temp file then rename, like the chat settings. */
export function writeInjectionSettings(storeDir: string, settings: InjectionSettings): void {
  const file = configPath(storeDir);
  const next = { ...readConfigObject(file), injection: settings };
  mkdirSync(storeDir, { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
