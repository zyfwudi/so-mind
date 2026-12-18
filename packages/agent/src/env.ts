import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveDbPath, sha256Fingerprint } from '@so-mind/mem';

/**
 * Where the memory store lives:
 *   - `'global'` : one store shared across projects, isolated by agentId.
 *   - `'project'`: a store under `<cwd>/.so-mind/`, physically per-project
 *     (travels with the repo).
 */
export type StorageMode = 'global' | 'project';

export interface StorageResolveOptions {
  /** Storage mode. Default `'global'`. */
  mode?: StorageMode;
  /** Working directory the identity/path derive from. Default `process.cwd()`. */
  cwd?: string;
  /** Explicit store directory — highest precedence, overrides mode/env. */
  dir?: string;
}

/** Default directory name for a project-local store. */
export const PROJECT_STORE_DIRNAME = '.so-mind' as const;
/** Env var that overrides the global store directory. */
export const STORE_DIR_ENV = 'SO_MIND_DIR' as const;
/** SQLite file name inside the resolved store directory. */
export const STORE_DB_FILENAME = 'memory.db' as const;

/**
 * Env var that overrides the local knowledge *import* directory — the default
 * scan root for local markdown / documents that `ingestKnowledge` reads. This
 * is only an import staging area: the content lands in the same store as the
 * conversation track (single store, multi-track), the files themselves are not
 * the authoritative storage.
 */
export const KNOWLEDGE_DIR_ENV = 'SO_MIND_KNOWLEDGE_DIR' as const;
/** Default sub-path (relative to the store dir) for the knowledge import root. */
export const PROJECT_KNOWLEDGE_DIRNAME = 'knowledge' as const;

/**
 * Embedder selection: `'openai'` | `'gateway'`, anything else (incl. unset) is
 * the vectorless lane. Read by the shells, not by the facade — see
 * `parseEmbedderChoice` in `./embedding/config.js`.
 */
export const EMBEDDER_ENV = 'SO_MIND_EMBEDDER' as const;
/**
 * Optional override for the embedding gateway's `token` cookie. The relay
 * normally substitutes the `{{ulp_token}}` placeholder, so this is only needed
 * when a relay expects a concrete token. A secret: it is read from the
 * environment only, never persisted to the store, logged, or echoed in an error
 * message.
 */
export const EMBED_TOKEN_ENV = 'SO_MIND_EMBED_TOKEN' as const;
/** Gateway (relay) origin override, e.g. `http://127.0.0.1:30001`. */
export const EMBED_BASE_URL_ENV = 'SO_MIND_EMBED_BASE_URL' as const;
/** Canonical shared gateway origin and token. EMBED_* names remain supported aliases. */
export const GATEWAY_BASE_URL_ENV = 'SO_MIND_GATEWAY_BASE_URL' as const;
export const GATEWAY_TOKEN_ENV = 'SO_MIND_GATEWAY_TOKEN' as const;
/** Shared relay HTTP path; default /rest. Downstream paths are configured separately. */
export const GATEWAY_PATH_ENV = 'SO_MIND_GATEWAY_PATH' as const;
/** Downstream routes the relay receives in mcp-proxy-path. Defaults use neutral /v1 routes. */
export const EMBED_PROXY_PATH_ENV = 'SO_MIND_EMBED_PROXY_PATH' as const;
export const CHAT_PROXY_PATH_ENV = 'SO_MIND_CHAT_PROXY_PATH' as const;
export const RERANK_PROXY_PATH_ENV = 'SO_MIND_RERANK_PROXY_PATH' as const;
/** Gateway model id override, e.g. `azure-text-embedding-3-large`. */
export const EMBED_MODEL_ENV = 'SO_MIND_EMBED_MODEL' as const;
/** Gateway output dimensionality override; must be a positive integer. */
export const EMBED_DIMENSIONS_ENV = 'SO_MIND_EMBED_DIMENSIONS' as const;
/**
 * Per-request embedding timeout in ms. The relay's latency is dominated by
 * fixed model overhead and routinely swings past 10s (measured 0.9–12.3s on
 * one endpoint), so the default is 30s. Raise it for a slow relay; lower it
 * when a fast failure matters more than a slow success.
 */
export const EMBED_TIMEOUT_MS_ENV = 'SO_MIND_EMBED_TIMEOUT_MS' as const;

/**
 * Rerank switch: `gateway` enables the cross-encoder rerank through the same relay
 * as the embedder (origin and token reuse the EMBED_* variables above). Off by default.
 */
export const RERANKER_ENV = 'SO_MIND_RERANKER' as const;

/**
 * Chat LLM switch: `gateway` enables distillation, persona and fact extraction through
 * the same relay as the embedder (origin and token reuse the EMBED_* variables above).
 * Off by default, so nothing calls a model unless asked.
 */
export const CHAT_ENV = 'SO_MIND_CHAT' as const;
/** Chat model id override; default `deepseek-v4.1-flash`. */
export const CHAT_MODEL_ENV = 'SO_MIND_CHAT_MODEL' as const;
export const CHAT_TIMEOUT_MS_ENV = 'SO_MIND_CHAT_TIMEOUT_MS' as const;
export const RERANK_MODEL_ENV = 'SO_MIND_RERANK_MODEL' as const;
export const RERANK_TIMEOUT_MS_ENV = 'SO_MIND_RERANK_TIMEOUT_MS' as const;

/**
 * CJK segmentation for the shells' FTS index: `jieba` (default) or `bigram`.
 * Switching re-tokenizes the existing index on next open.
 */
export const CJK_SEGMENTER_ENV = 'SO_MIND_CJK_SEGMENTER' as const;

/**
 * One switch for the two settings that normally travel together. `local` (also what unset means)
 * is the offline default: no vectors, no model calls. `gateway` turns on the internal gateway for
 * both the embedder and the chat model (distillation, persona, facts). A variable set on its own
 * (`SO_MIND_EMBEDDER`, `SO_MIND_CHAT`) always wins over the profile, so `gateway` plus
 * `SO_MIND_CHAT=off` is "vectors, but no model calls". The reranker is not part of it: it adds
 * latency to every recall, so it stays its own opt-in.
 */
export const PROFILE_ENV = 'SO_MIND_PROFILE' as const;
export type MemoryProfile = 'local' | 'gateway';

type EnvLike = Record<string, string | undefined>;

/** Prefer the new namespace; old environment variables remain migration aliases. */
export function readMindEnv(key: string, env: EnvLike = process.env): string | undefined {
  return env[key] ?? (key.startsWith('SO_MIND_') ? env[key.replace('SO_MIND_', 'SO_MEMORY_')] : undefined);
}

/** Do not silently abandon an existing store or mint a new identity on rename. */
function defaultStoreDirectory(root: string): string {
  const current = join(root, PROJECT_STORE_DIRNAME);
  const legacy = join(root, '.so-memory');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

/** Unknown values fall back to `local`: an always-available memory beats a loud failure. */
export function parseProfile(raw: string | undefined): MemoryProfile {
  return (raw ?? '').trim().toLowerCase() === 'gateway' ? 'gateway' : 'local';
}

const PROFILE_DEFAULTS: Record<MemoryProfile, Record<string, string>> = {
  local: {},
  gateway: { [EMBEDDER_ENV]: 'gateway', [CHAT_ENV]: 'gateway' },
};

/**
 * The environment with the profile's defaults filled in under any variable the caller set.
 * Every reader of `SO_MIND_EMBEDDER` / `SO_MIND_CHAT` goes through this, so a shell, the
 * proxy and the panel cannot disagree about what the profile means. A blank value counts as unset.
 */
export function withProfile(env: EnvLike = process.env): EnvLike {
  const out: EnvLike = { ...env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('SO_MEMORY_')) {
      const canonical = key.replace('SO_MEMORY_', 'SO_MIND_');
      if (out[canonical] === undefined) out[canonical] = env[key];
    }
  }
  const defaults = PROFILE_DEFAULTS[parseProfile(out[PROFILE_ENV])];
  for (const [key, value] of Object.entries(defaults)) {
    if ((out[key] ?? '').trim() === '') out[key] = value;
  }
  return out;
}

/**
 * Derive a stable agentId from a working directory. The basename keeps it
 * human-readable; a hash of the normalized absolute path prevents collisions
 * between same-named directories.
 *
 * Note: the hash is over the absolute path, so moving the directory or
 * switching machines yields a NEW agentId (memories won't carry over in a
 * global store — that's the intended "identity follows the machine" semantics;
 * use project-local storage to make memories travel with the repo instead).
 */
export function resolveAgentId(cwd: string = process.cwd()): string {
  const abs = resolve(cwd);
  const name = basename(abs);
  // sha256Fingerprint normalizes with trim().toLowerCase() and returns 16 hex
  // chars (no prefix here); 12 is ample to avoid basename collisions.
  const hash = sha256Fingerprint(abs, '').slice(0, 12);
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  return `${slug || 'root'}-${hash}`;
}

/**
 * The project a working directory belongs to: the nearest ancestor (or itself) that holds
 * a `.git` entry. A shell that lets the person `cd` around inside one project, as Claude
 * Code does, would otherwise get a different agentId per directory and split one project's
 * memory, and one conversation, across several owners.
 *
 * Outside any git work tree the directory itself is returned, unchanged, so nothing that
 * worked before moves. Symlinks are resolved first, so `/tmp/x` and `/private/tmp/x` agree.
 * A `.git` that is a file (worktrees, submodules) counts the same as a directory.
 */
export function resolveProjectRoot(cwd: string = process.cwd()): string {
  let start = resolve(cwd);
  try {
    start = realpathSync(start);
  } catch {
    /* a directory that no longer exists still keeps its own path */
    return start;
  }
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

/**
 * Canonical `host/owner/repo` for a git remote URL, or `undefined` when it names no host
 * (a local path or `file://`). `git@h:o/r.git` and `https://user:tok@h/o/r` agree, and the
 * credentials never reach the result.
 */
export function normalizeRemoteUrl(url: string): string | undefined {
  const raw = url.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@\s/]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(raw);
  if (scp?.[1] && scp[2] !== undefined && !/^[a-z]:[\\/]/i.test(raw)) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const u = new URL(raw);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return undefined;
    }
  }
  const repo = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!host || !repo) return undefined;
  return `${host}/${repo}`.toLowerCase();
}

/** The `url` of `origin` (else the first remote) from a git config file's text. */
function remoteUrlFromGitConfig(text: string): string | undefined {
  const urls = new Map<string, string>();
  let remote: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[(.+?)\]\s*$/.exec(line);
    if (section?.[1] !== undefined) {
      remote = /^remote\s+"(.+)"$/.exec(section[1])?.[1];
      continue;
    }
    const kv = /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
    if (remote !== undefined && kv?.[1] && !urls.has(remote)) urls.set(remote, kv[1]);
  }
  return urls.get('origin') ?? urls.values().next().value;
}

/** Path of the git config that holds the remotes for the work tree rooted at `root`. */
function gitConfigPath(root: string): string | undefined {
  try {
    const dotGit = join(root, '.git');
    let gitDir = dotGit;
    const pointer = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (pointer?.[1]) gitDir = resolve(root, pointer[1]);
    // A linked worktree keeps its remotes in the main repository, named by `commondir`.
    const common = join(gitDir, 'commondir');
    if (existsSync(common)) gitDir = resolve(gitDir, readFileSync(common, 'utf8').trim());
    return join(gitDir, 'config');
  } catch {
    // `.git` is a directory (readFileSync throws EISDIR) or unreadable.
    const config = join(root, '.git', 'config');
    return existsSync(config) ? config : undefined;
  }
}

/**
 * Stable identity of the project a working directory belongs to, for tagging sessions so
 * recall can favour the current project's memories.
 *
 * With a git remote it is `host/owner/repo`, the same on every machine and clone, which is
 * what a cloud store needs. Without one it falls back to {@link resolveAgentId} of the
 * project root: stable on this machine, not across machines. The absolute path itself is
 * never part of the key.
 */
export function resolveWorkspace(cwd: string = process.cwd()): string {
  const root = resolveProjectRoot(cwd);
  const config = gitConfigPath(root);
  if (config) {
    try {
      const url = remoteUrlFromGitConfig(readFileSync(config, 'utf8'));
      const key = url ? normalizeRemoteUrl(url) : undefined;
      if (key) return key;
    } catch {
      /* unreadable config: use the local fallback below */
    }
  }
  return resolveAgentId(root);
}

/**
 * Resolve the SQLite db path for the store.
 *   - explicit `dir`  → `<dir>/memory.db`
 *   - `'project'` mode → `<cwd>/.so-mind/memory.db`
 *   - `'global'` mode  → `$SO_MIND_DIR/memory.db` or `~/.so-mind/memory.db`
 */
export function resolveStorePath(opts: StorageResolveOptions = {}): string {
  const cwd = resolve(opts.cwd ?? process.cwd());
  // Pure path joins delegate to the kernel's `resolveDbPath`; only the
  // `global` branch reads env/homedir (the IO this function owns).
  if (opts.dir) return resolveDbPath({ dir: opts.dir, file: STORE_DB_FILENAME });
  if ((opts.mode ?? 'global') === 'project') {
    return resolveDbPath({ dir: defaultStoreDirectory(cwd), file: STORE_DB_FILENAME });
  }
  const base = readMindEnv(STORE_DIR_ENV) ?? defaultStoreDirectory(homedir());
  return resolveDbPath({ dir: base, file: STORE_DB_FILENAME });
}

/**
 * Resolve the local knowledge *import* directory — the default scan root for
 * `ingestKnowledge` when the caller doesn't pass an explicit source path. It
 * shares the store's location (knowledge and conversation live in ONE store,
 * isolated only by the `track` tag), so this returns a `knowledge/` sub-dir of
 * wherever the store db lives:
 *   - explicit `dir`  → `<dir>/knowledge`
 *   - `'project'` mode → `<cwd>/.so-mind/knowledge`
 *   - `'global'` mode  → `$SO_MIND_KNOWLEDGE_DIR`, else `<store dir>/knowledge`
 *
 * This is an import staging area only: files here are read once and their
 * content is remembered into the store; the files are not the storage.
 */
export function resolveKnowledgeImportDir(opts: StorageResolveOptions = {}): string {
  const cwd = resolve(opts.cwd ?? process.cwd());
  if (opts.dir) return join(resolve(opts.dir), PROJECT_KNOWLEDGE_DIRNAME);
  if ((opts.mode ?? 'global') === 'project') {
    return join(defaultStoreDirectory(cwd), PROJECT_KNOWLEDGE_DIRNAME);
  }
  const explicit = readMindEnv(KNOWLEDGE_DIR_ENV);
  if (explicit) return resolve(explicit);
  const storeBase = readMindEnv(STORE_DIR_ENV) ?? defaultStoreDirectory(homedir());
  return join(resolve(storeBase), PROJECT_KNOWLEDGE_DIRNAME);
}

/** Env var that pins the person identity. Wins over the generated `identity.json`. */
export const USER_ID_ENV = 'SO_MIND_USER_ID' as const;
/** Identity file kept beside the store db, so every shell on one store shares one person. */
export const IDENTITY_FILENAME = 'identity.json' as const;

/**
 * The person identity (`userId`) for a store. Every agent on the machine that
 * opens the same store resolves the same value, which is what lets one person's
 * agents read each other's private memory (the ACL owner rule matches on
 * `userId` as well as `agentId`).
 *
 * Precedence: `SO_MIND_USER_ID` → `<store dir>/identity.json` → a random id,
 * written there on first use. To adopt a real identity later, set the env var
 * or edit the file; memories written under the old id can be re-owned with
 * `AgentMemory.adoptLegacyOwnership`.
 *
 * A malformed or unreadable file is a hard error rather than a silent new id:
 * minting a second identity would orphan everything already written.
 */
export function resolveUserId(opts: StorageResolveOptions = {}): string {
  const fromEnv = readMindEnv(USER_ID_ENV)?.trim();
  if (fromEnv) return fromEnv;

  const file = join(dirname(resolveStorePath(opts)), IDENTITY_FILENAME);
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(
        `resolveUserId: cannot read ${file} (${err instanceof Error ? err.message : String(err)}). ` +
          `Fix or remove it; set ${USER_ID_ENV} to override.`,
      );
    }
    const id = (parsed as { userId?: unknown } | null)?.userId;
    if (typeof id === 'string' && id.trim()) return id.trim();
    throw new Error(`resolveUserId: ${file} has no "userId" string. Fix or remove it.`);
  }

  const id = `user-${randomBytes(8).toString('hex')}`;
  mkdirSync(dirname(file), { recursive: true });
  // `wx`: if another process created it between the check and now, keep theirs.
  try {
    writeFileSync(file, `${JSON.stringify({ userId: id, createdAt: new Date().toISOString() }, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return resolveUserId(opts);
    throw err;
  }
  return id;
}
