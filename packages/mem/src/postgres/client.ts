/**
 * Structural types over the optional `pg` peer, so the kernel compiles and
 * runs without it installed. `pg` is only imported when a connection string
 * (rather than a caller-supplied pool) is given.
 */
export interface PgQueryResult<R = unknown> {
  rows: R[];
  rowCount: number | null;
}

export interface PgQueryable {
  query<R = unknown>(text: string, params?: unknown[]): Promise<PgQueryResult<R>>;
}

export interface PgClientLike extends PgQueryable {
  release(err?: unknown): void;
}

export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export interface PgConnectionOptions {
  /** libpq-style URL. Ignored when `pool` is supplied. */
  connectionString?: string;
  /** Bring-your-own pool (the caller keeps ownership and closes it). */
  pool?: PgPoolLike;
  /** Max pool size when we create the pool. Default 10. */
  max?: number;
}

export async function resolvePgPool(
  opts: PgConnectionOptions,
): Promise<{ pool: PgPoolLike; owned: boolean }> {
  if (opts.pool) return { pool: opts.pool, owned: false };
  if (!opts.connectionString) {
    throw new Error("postgres: provide either 'connectionString' or 'pool'");
  }
  // `pg` is an optional peer with no bundled types here, so the module shape is
  // only known structurally: a `Pool` ctor on either the namespace or default.
  type PgModule = {
    Pool?: new (cfg: { connectionString: string; max: number }) => PgPoolLike;
    default?: { Pool?: new (cfg: { connectionString: string; max: number }) => PgPoolLike };
  };
  let mod: PgModule;
  try {
    mod = (await import('pg')) as PgModule;
  } catch {
    throw new Error(
      "postgres backend needs the optional peer dependency 'pg' — install it (e.g. `pnpm add pg`)",
    );
  }
  const Pool = mod.Pool ?? mod.default?.Pool;
  if (!Pool) throw new Error("postgres backend: the installed 'pg' exposes no Pool constructor");
  return {
    pool: new Pool({ connectionString: opts.connectionString, max: opts.max ?? 10 }),
    owned: true,
  };
}

/** Run `fn` inside BEGIN/COMMIT on one pooled connection; ROLLBACK on throw. */
export async function withTx<T>(pool: PgPoolLike, fn: (q: PgQueryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: unknown;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr; // connection is unusable — make the pool drop it
    }
    throw e;
  } finally {
    client.release(broken);
  }
}

// Arbitrary constant: serializes concurrent first-time DDL (CREATE EXTENSION /
// CREATE TABLE IF NOT EXISTS race on pg_catalog unique indexes otherwise).
const INIT_LOCK_KEY = 727_001;

export async function withInitLock<T>(
  pool: PgPoolLike,
  fn: (q: PgQueryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: unknown;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [INIT_LOCK_KEY]);
    try {
      return await fn(client);
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [INIT_LOCK_KEY]);
      } catch (unlockErr) {
        broken = unlockErr;
      }
    }
  } finally {
    client.release(broken);
  }
}

export function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

/** Schema-qualified, quoted table name (`"schema"."name"` or `"name"`). */
export function qt(schema: string | undefined, name: string): string {
  return schema ? `${quoteIdent(schema)}.${quoteIdent(name)}` : quoteIdent(name);
}

export async function ensurePgSchema(q: PgQueryable, schema: string | undefined): Promise<void> {
  if (schema) await q.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
}

/** Postgres text/jsonb reject NUL; drop it rather than fail the whole write. */
export function pgText(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping NUL is the point
  return s.replace(/\u0000/g, '');
}

export function pgJson(value: unknown): string {
  // JSON.stringify emits NUL as the 6-char escape \u0000, which jsonb rejects.
  return JSON.stringify(value ?? null).replace(/\\u0000/g, '');
}

export function toVectorLiteral(v: Float32Array): string {
  return `[${Array.from(v).join(',')}]`;
}

export function parseVector(text: string): Float32Array {
  return Float32Array.from(JSON.parse(text) as number[]);
}

/** int8 columns come back from `pg` as strings. */
export function num(v: unknown): number {
  return typeof v === 'number' ? v : Number(v);
}

export interface Col {
  name: string;
  /** Wrap the bound placeholder, e.g. `(ph) => `${ph}::jsonb``. */
  expr?: (ph: string) => string;
}

/**
 * Multi-row `INSERT ... ON CONFLICT (key) DO UPDATE`. Rows are de-duplicated by
 * key (last wins) because Postgres rejects a statement that would touch the
 * same row twice, and chunked to stay under the 65535 bind-parameter cap.
 */
export async function upsertRows(
  q: PgQueryable,
  table: string,
  cols: Col[],
  rows: unknown[][],
  key = 'id',
): Promise<void> {
  if (rows.length === 0) return;
  const ki = cols.findIndex((c) => c.name === key);
  if (ki < 0) throw new Error(`upsertRows: key column '${key}' not in column list`);
  const uniq = [...new Map(rows.map((r) => [r[ki], r] as const)).values()];
  const names = cols.map((c) => quoteIdent(c.name)).join(', ');
  const sets = cols
    .filter((c) => c.name !== key)
    .map((c) => `${quoteIdent(c.name)} = EXCLUDED.${quoteIdent(c.name)}`)
    .join(', ');
  const per = Math.max(1, Math.floor(60_000 / cols.length));
  for (let i = 0; i < uniq.length; i += per) {
    const params: unknown[] = [];
    const tuples = uniq.slice(i, i + per).map(
      (r) =>
        `(${cols
          .map((c, ci) => {
            params.push(r[ci] ?? null);
            const ph = `$${params.length}`;
            return c.expr ? c.expr(ph) : ph;
          })
          .join(', ')})`,
    );
    const conflict = sets ? `DO UPDATE SET ${sets}` : 'DO NOTHING';
    await q.query(
      `INSERT INTO ${table} (${names}) VALUES ${tuples.join(', ')} ON CONFLICT (${quoteIdent(key)}) ${conflict}`,
      params,
    );
  }
}

/** Escape `%`, `_` and `\` for use in LIKE ... ESCAPE '\'. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&');
}
