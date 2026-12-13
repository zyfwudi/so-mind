/**
 * Principals — reserved metadata contract for storage-level access pre-filtering.
 *
 * A memory may carry `metadata.principals`: a flat set of opaque labels naming
 * who can possibly read it (e.g. `user:u1`, `team:core`). A query may carry the
 * caller's own labels; a store that honours them returns only rows whose set
 * intersects the caller's, so unreadable rows never leave the database.
 *
 * The kernel never interprets a label — it only intersects two string sets. What
 * the labels mean, and how they are derived from visibility / team / role rules,
 * is policy and lives in the agent facade (`agent/src/acl.ts`).
 *
 * Semantics a store must implement:
 *   - key absent  → the row is NOT filtered (legacy rows written before this
 *                   contract; the caller's own access check still applies);
 *   - key present → the row is returned only when its set shares at least one
 *                   label with the query's set. An empty set matches nobody.
 *
 * It is a pre-filter that may admit more than the final access decision does,
 * never less, so it is safe to layer under an authoritative per-row check.
 */
export const PRINCIPALS_METADATA_KEY = 'principals' as const;

/**
 * Reference semantics of the pre-filter, shared by every store that filters in
 * process (in-memory, SQLite, remote adapters) so they cannot drift from the SQL
 * a database-backed store pushes down.
 *
 * `wanted` undefined or the row lacking the key → pass (see contract above). A
 * present but malformed value (not an array of strings) is treated as an empty
 * set, i.e. fail closed: a row that claims access control but cannot be read
 * must not be handed to everyone.
 */
export function passesPrincipals(
  metadata: Record<string, unknown> | undefined,
  wanted: readonly string[] | undefined,
): boolean {
  if (wanted === undefined) return true;
  if (!metadata || !(PRINCIPALS_METADATA_KEY in metadata)) return true;
  const have = metadata[PRINCIPALS_METADATA_KEY];
  if (!Array.isArray(have)) return false;
  return have.some((p) => typeof p === 'string' && wanted.includes(p));
}
