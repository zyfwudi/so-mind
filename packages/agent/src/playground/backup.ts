import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';

// Same base as tokenizer/jieba.ts: the ESM build has no `__filename`, so fall back to
// `import.meta.url`. A bare `__filename` makes the whole ESM bundle unimportable.
const requireBase = typeof __filename !== 'undefined' ? __filename : import.meta.url;
const nodeRequire = createRequire(requireBase);

/**
 * Consistent copy of the SQLite store, taken while other shells may be writing.
 * `VACUUM INTO` reads one snapshot (it works with WAL and with other open
 * connections), so the copy is never half-written the way a plain file copy can be.
 * Written beside the store as `backups/<name>.<stamp>.db`; never overwrites.
 */
export function backupStoreFile(dbPath: string, now: Date = new Date()): string {
  if (!existsSync(dbPath)) throw new Error(`backupStoreFile: no database at ${dbPath}`);
  const dir = join(dirname(dbPath), 'backups');
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const target = join(dir, `${basename(dbPath, '.db')}.${stamp}.db`);
  if (existsSync(target)) throw new Error(`backupStoreFile: ${target} already exists`);
  const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // The path is ours (a timestamp under the store dir), but quote defensively.
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  return target;
}
