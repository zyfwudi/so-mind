import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * What a session has already been handed: memory id → fingerprint of the content that was
 * injected. A hook is a fresh process per event, so this has to live on disk between turns.
 * Fingerprints, not text: an unchanged memory is skipped, a rewritten one (same id, new
 * content, e.g. a rebuilt persona) is injected again.
 */
export type InjectedSeen = Record<string, string>;

export interface InjectStateStore {
  load(sessionId: string): Promise<InjectedSeen>;
  save(sessionId: string, seen: InjectedSeen): Promise<void>;
  clear(sessionId: string): Promise<void>;
}

/** Reserved key in the seen map: a query-driven recall already ran this session. Not a memory id. */
export const RECALLED_KEY = '~recalled';

export function contentFingerprint(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

// Whole-prompt acknowledgements that carry no topic. Anything longer than the bare word
// ("继续修 foo") still recalls.
const ACK =
  /^(ok|okay|k|yes|y|no|n|thanks|thank you|thx|ty|continue|go on|go ahead|proceed|next|done|lgtm|好的?|好吧|行|可以|嗯+|哦+|是的?|对的?|不用了?|没问题|谢谢|多谢|继续|下一步|接着|开始吧?|确认|同意|收到|明白了?)$/i;
const BARE_SLASH_COMMAND = /^\/[\w:-]+$/;
const TRAILING_PUNCT = /[\s。.!！?？,，~～…]+$/u;

/**
 * Whether a prompt is worth a query-driven recall. A bare acknowledgement or a bare slash
 * command has no topic, so recalling on it only drags in unrelated memories.
 */
export function shouldRecall(prompt: string | undefined): boolean {
  const text = (prompt ?? '').trim().replace(TRAILING_PUNCT, '');
  if (!text) return false;
  if (BARE_SLASH_COMMAND.test(text)) return false;
  return !ACK.test(text);
}

const MAX_SEEN = 500;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function isSeen(value: unknown): value is InjectedSeen {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every((v) => typeof v === 'string')
  );
}

/**
 * One small JSON file per session under `dir`. The session id is hashed for the file name, so
 * a host-supplied id can never walk out of the directory. Any read problem reads as "nothing
 * seen yet", which only costs a repeated injection.
 */
export function createFileInjectState(
  dir: string,
  opts: { maxAgeMs?: number } = {},
): InjectStateStore {
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const fileOf = (sessionId: string) =>
    join(dir, `${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}.json`);

  // Sessions that never reach SessionEnd (killed terminal) would otherwise leave files behind.
  const prune = async () => {
    const now = Date.now();
    for (const name of await readdir(dir)) {
      if (!name.endsWith('.json')) continue;
      const path = join(dir, name);
      const info = await stat(path).catch(() => undefined);
      if (info && now - info.mtimeMs > maxAgeMs) await rm(path, { force: true });
    }
  };

  return {
    async load(sessionId) {
      try {
        const parsed: unknown = JSON.parse(await readFile(fileOf(sessionId), 'utf8'));
        return isSeen(parsed) ? parsed : {};
      } catch {
        return {};
      }
    },
    async save(sessionId, seen) {
      const entries = Object.entries(seen);
      // Oldest first in insertion order, so the cap drops the oldest injections.
      const capped = Object.fromEntries(entries.slice(-MAX_SEEN));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = fileOf(sessionId);
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(capped), { mode: 0o600 });
      await rename(tmp, file);
      await prune().catch(() => undefined);
    },
    async clear(sessionId) {
      await rm(fileOf(sessionId), { force: true });
    },
  };
}
