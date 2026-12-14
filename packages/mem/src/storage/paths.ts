import { resolve, join } from 'node:path';
import { STORAGE } from './schema.js';

/**
 * Pure db-path resolution — no env, no cwd, no IO. Just decides which absolute
 * file path a single store should live at, given either an explicit `dbPath`
 * or a `dir` + optional `file`.
 *
 * This is deliberately kept free of `process.env` / `process.cwd()` so it can
 * be reused by both the kernel's single-store factories and the agent's
 * env-aware `resolveStorePath` (which layers `SO_MEMORY_DIR` / homedir on top).
 *
 *   resolveDbPath({ dbPath: '/data/x.db' })          // → /data/x.db
 *   resolveDbPath({ dir: '/data/mem' })             // → /data/mem/memory.db
 *   resolveDbPath({ dir: '/data/mem', file: 'v.db' }) // → /data/mem/v.db
 */
export interface ResolveDbPathOptions {
  /** Explicit file path — highest precedence. */
  dbPath?: string;
  /** Directory the db lives in; combined with `file`. */
  dir?: string;
  /** Filename inside `dir`. Defaults to the cold-store filename `memory.db`. */
  file?: string;
}

export function resolveDbPath(opts: ResolveDbPathOptions): string {
  if (opts.dbPath) return resolve(opts.dbPath);
  if (opts.dir) return resolve(join(opts.dir, opts.file ?? STORAGE.coldDbFile));
  throw new Error("resolveDbPath: provide either 'dbPath' or 'dir'");
}
