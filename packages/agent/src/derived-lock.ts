import type { ForgetStore, ForgettableMemory } from '@so-memory/mem';

/**
 * Single-writer lock for derived (L1/L2) writes, kept as a sentinel row in the
 * forget ledger: `derived-lock:<ownerKey>`.
 *
 * Why it exists: hook (one process per event), proxy, panel and CLI share one
 * db file, and merging beliefs is read-modify-write (union sourceIds, append
 * history). `busy_timeout` + WAL only make single statements atomic, so two
 * concurrent merges would lose an update.
 *
 * Acquisition is atomic when the ledger exposes `withImmediate` (SqliteStore:
 * `BEGIN IMMEDIATE`, sync callback). Stores without it (in-memory test ledgers)
 * are single-process, so an in-process queue is enough there.
 */

export const DERIVED_LOCK_PREFIX = 'derived-lock:' as const;
/** A crashed holder's lock lapses after this long. */
export const DERIVED_LOCK_TTL_MS = 10 * 60 * 1000;

interface LockBody {
  token: string;
  lockedAt: number;
}

type Ledger = ForgetStore<ForgettableMemory>;

interface ImmediateLedger {
  withImmediate<R>(
    fn: (tx: {
      get(id: string): ForgettableMemory | null;
      set(id: string, v: ForgettableMemory): void;
    }) => R,
  ): R;
}

function hasImmediate(l: Ledger): l is Ledger & ImmediateLedger {
  return typeof (l as unknown as Partial<ImmediateLedger>).withImmediate === 'function';
}

/** Ledger ids that hold control state (locks, cursors), never memories. */
const CONTROL_ROW_PREFIXES = [DERIVED_LOCK_PREFIX, 'consolidate-state:'] as const;

export function isControlRow(id: string): boolean {
  return CONTROL_ROW_PREFIXES.some((p) => id.startsWith(p));
}

/**
 * Ledger view for forget passes (sweep, retention, capacity/stale eviction,
 * live counts): `list()` omits control rows so they are never decayed, deduped,
 * evicted or counted toward the safety valve. Everything else passes through,
 * so the underlying store (and the lock, which uses it directly) is untouched.
 */
export function forgetView(ledger: Ledger): Ledger {
  return {
    list: async () => (await ledger.list()).filter((r) => !isControlRow(r.id)),
    get: (id) => ledger.get(id),
    set: (id, v) => ledger.set(id, v),
    delete: (id) => ledger.delete(id),
    setMany: (items) => ledger.setMany(items),
    deleteMany: (ids) => ledger.deleteMany(ids),
  };
}

export function derivedLockId(ownerKey: string): string {
  return `${DERIVED_LOCK_PREFIX}${ownerKey}`;
}

function lockRow(id: string, body: LockBody | null, nowIso: string): ForgettableMemory {
  return {
    id,
    content: JSON.stringify(body ?? {}),
    createdAt: nowIso,
    updatedAt: nowIso,
    lastAccessedAt: nowIso,
    accessCount: 0,
    // Control state, not a memory. strength/importance do NOT protect it from a
    // sweep (decay still applies); `forgetView` hides it from forget passes.
    strength: 1,
    importance: 1,
    reinforcements: 0,
  };
}

function parseBody(row: ForgettableMemory | null): LockBody | null {
  if (!row) return null;
  try {
    const b = JSON.parse(row.content) as Partial<LockBody>;
    return typeof b.token === 'string' && typeof b.lockedAt === 'number'
      ? { token: b.token, lockedAt: b.lockedAt }
      : null;
  } catch {
    // Corrupt row reads as "free": self-heals instead of wedging the owner.
    return null;
  }
}

// In-process chain for ledgers without withImmediate, scoped per ledger instance
// so unrelated stores (and tests) never queue behind each other.
const fallbackChains = new WeakMap<object, Map<string, Promise<unknown>>>();

export interface AcquireOptions {
  ttlMs?: number;
  now?: number;
}

/** Try to take the lock. Returns a release function, or `null` when held. */
export async function acquireDerivedLock(
  ledger: Ledger,
  ownerKey: string,
  opts: AcquireOptions = {},
): Promise<(() => Promise<void>) | null> {
  const ttl = opts.ttlMs ?? DERIVED_LOCK_TTL_MS;
  const now = opts.now ?? Date.now();
  const id = derivedLockId(ownerKey);
  const token = `${process.pid}-${now}-${Math.random().toString(36).slice(2)}`;
  const nowIso = new Date(now).toISOString();

  const tryTake = (cur: LockBody | null): boolean => !cur || now - cur.lockedAt >= ttl;

  let taken: boolean;
  if (hasImmediate(ledger)) {
    taken = ledger.withImmediate((tx) => {
      if (!tryTake(parseBody(tx.get(id)))) return false;
      tx.set(id, lockRow(id, { token, lockedAt: now }, nowIso));
      return true;
    });
  } else {
    let chains = fallbackChains.get(ledger);
    if (!chains) {
      chains = new Map();
      fallbackChains.set(ledger, chains);
    }
    const prev = chains.get(id) ?? Promise.resolve();
    const run = prev.then(async () => {
      if (!tryTake(parseBody(await ledger.get(id)))) return false;
      await ledger.set(id, lockRow(id, { token, lockedAt: now }, nowIso));
      return true;
    });
    chains.set(
      id,
      run.catch(() => undefined),
    );
    taken = await run;
  }
  if (!taken) return null;

  return async () => {
    // Release only our own stamp: if the TTL lapsed and someone else took the
    // lock, deleting theirs would let a third writer in.
    if (hasImmediate(ledger)) {
      ledger.withImmediate((tx) => {
        if (parseBody(tx.get(id))?.token === token) tx.set(id, lockRow(id, null, nowIso));
      });
    } else if (parseBody(await ledger.get(id))?.token === token) {
      await ledger.set(id, lockRow(id, null, nowIso));
    }
  };
}
