import type { SqliteDatabase } from '../../shared/sqlite-driver.js';

export interface SqliteVecDriver {
  /** Load result: 'ready' if vec0 is available; 'unavailable' with reason otherwise. */
  status: 'ready' | 'unavailable';
  reason?: string;
}

interface SqliteVecModule {
  load: (db: unknown) => void;
  getLoadablePath?: () => string;
}

interface NativeBetter {
  loadExtension?: (path: string) => unknown;
  enableLoadExtension?: (flag: boolean) => unknown;
}
interface NativeNodeSqlite {
  loadExtension?: (path: string) => unknown;
  enableLoadExtension?: (flag: boolean) => unknown;
}

/**
 * Try to install the sqlite-vec extension into a SqliteDatabase. Returns a
 * `status` flag so callers can degrade gracefully without try/catch noise.
 *
 * Three things can fail:
 *  1. The `sqlite-vec` npm package isn't installed (optional peer).
 *  2. The driver doesn't expose `enableLoadExtension` (Node 22's node:sqlite
 *     requires the `--experimental-sqlite` flag to expose it on some builds).
 *  3. The extension binary is unavailable for the host platform.
 *
 * In each case we return 'unavailable' with a short reason; the caller flips
 * to a BLOB-based fallback schema.
 */
export async function loadSqliteVec(db: SqliteDatabase): Promise<SqliteVecDriver> {
  let mod: SqliteVecModule;
  try {
    mod = (await import('sqlite-vec')) as unknown as SqliteVecModule;
  } catch (err) {
    return {
      status: 'unavailable',
      reason: `sqlite-vec package not installed (${describe(err)})`,
    };
  }

  const native = db.native() as NativeBetter & NativeNodeSqlite;
  try {
    if (typeof native.enableLoadExtension === 'function') {
      native.enableLoadExtension(true);
    }
  } catch (err) {
    return {
      status: 'unavailable',
      reason: `enableLoadExtension failed (${describe(err)})`,
    };
  }

  try {
    mod.load(native);
  } catch (err) {
    return {
      status: 'unavailable',
      reason: `sqlite-vec load failed (${describe(err)})`,
    };
  }

  try {
    if (typeof native.enableLoadExtension === 'function') {
      native.enableLoadExtension(false);
    }
  } catch {
    /* not fatal */
  }

  return { status: 'ready' };
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
