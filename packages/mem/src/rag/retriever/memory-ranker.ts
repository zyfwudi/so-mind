import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../../shared/sqlite-driver.js';
import type { QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { RetrievedDocument, Retriever } from './types.js';

export interface MemoryStats {
  /** Unix ms when the doc first entered memory. */
  createdAt?: number;
  /** Unix ms of the most recent read. */
  lastAccessedAt?: number;
  /** Total number of retrievals recorded so far. */
  accessCount?: number;
  /**
   * Application-supplied importance in [0, 1]. Sources: lesson subsystem
   * priors, user pins, LLM salience scores.
   */
  salience?: number;
}

export interface MemoryStatsStore {
  get(id: string): Promise<MemoryStats | undefined>;
  mget(ids: string[]): Promise<Array<MemoryStats | undefined>>;
  recordAccess(id: string, at: number): Promise<void>;
}

export class InMemoryMemoryStatsStore implements MemoryStatsStore {
  private readonly stats = new Map<string, MemoryStats>();

  async get(id: string): Promise<MemoryStats | undefined> {
    return this.stats.get(id);
  }

  async mget(ids: string[]): Promise<Array<MemoryStats | undefined>> {
    return ids.map((id) => this.stats.get(id));
  }

  async recordAccess(id: string, at: number): Promise<void> {
    const prev = this.stats.get(id) ?? {};
    this.stats.set(id, {
      ...prev,
      createdAt: prev.createdAt ?? at,
      lastAccessedAt: at,
      accessCount: (prev.accessCount ?? 0) + 1,
    });
  }

  /** Seed stats for a doc (createdAt / salience). Access counters left alone. */
  seed(id: string, stats: Partial<MemoryStats>): void {
    const prev = this.stats.get(id) ?? {};
    // An existing createdAt wins: rewriting a doc must not reset its age.
    this.stats.set(id, { ...prev, ...stats, createdAt: prev.createdAt ?? stats.createdAt });
  }

  /** Symmetric with SqliteMemoryStatsStore.delete — supports `Memory.forget`. */
  async delete(ids: string[]): Promise<void> {
    for (const id of ids) this.stats.delete(id);
  }
}

export interface SqliteMemoryStatsStoreOptions {
  dbPath: string;
  /**
   * Namespace for the table — lets multiple `Memory` instances share a
   * single sqlite file without colliding. Restricted to `[A-Za-z_][A-Za-z0-9_]*`.
   */
  namespace?: string;
}

/**
 * SQLite-backed persistent stats store. Survives process restart so the
 * MemoryRanker's recency / frequency / salience signals actually
 * accumulate across sessions — the InMemory version resets on every boot
 * and quietly downgrades the ranker to a similarity-only baseline.
 *
 * Schema is intentionally flat + upsert-only: three counters + one
 * float. No history, no aggregation — those belong upstream if needed.
 *
 * Uses the shared sqlite driver pool, so it inherits WAL/pragmas from the
 * rest of mem and can safely share a db file with the vector store or
 * record manager.
 */
export class SqliteMemoryStatsStore implements MemoryStatsStore {
  private readonly db: SqliteDatabase;
  private readonly table: string;

  constructor(opts: SqliteMemoryStatsStoreOptions) {
    const ns = opts.namespace ?? 'default';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ns)) {
      throw new Error(`SqliteMemoryStatsStore: invalid namespace '${ns}'`);
    }
    const dbPath = resolve(opts.dbPath);
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath).db;
    this.table = `"mem_stats_${ns}"`;
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${this.table}(
         id TEXT PRIMARY KEY NOT NULL,
         created_at INTEGER,
         last_accessed_at INTEGER,
         access_count INTEGER NOT NULL DEFAULT 0,
         salience REAL
       )`,
    );
  }

  async get(id: string): Promise<MemoryStats | undefined> {
    const row = this.db
      .prepare(
        `SELECT created_at, last_accessed_at, access_count, salience
         FROM ${this.table} WHERE id = ?`,
      )
      .get(id) as
      | {
          created_at: number | null;
          last_accessed_at: number | null;
          access_count: number;
          salience: number | null;
        }
      | undefined;
    if (!row) return undefined;
    return rowToStats(row);
  }

  async mget(ids: string[]): Promise<Array<MemoryStats | undefined>> {
    if (ids.length === 0) return [];
    // sqlite's parameter binding has a per-statement limit (999 by
    // default). Chunk to stay well under.
    const CHUNK = 500;
    const found = new Map<string, MemoryStats>();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, created_at, last_accessed_at, access_count, salience
           FROM ${this.table} WHERE id IN (${placeholders})`,
        )
        .all(...slice) as Array<{
        id: string;
        created_at: number | null;
        last_accessed_at: number | null;
        access_count: number;
        salience: number | null;
      }>;
      for (const r of rows) found.set(r.id, rowToStats(r));
    }
    return ids.map((id) => found.get(id));
  }

  async recordAccess(id: string, at: number): Promise<void> {
    // Single upsert: bump counter, refresh lastAccessedAt, seed createdAt
    // on first insert. `COALESCE(created_at, ?)` preserves an existing
    // createdAt (which the seed call may have written), otherwise falls
    // back to the access timestamp.
    this.db
      .prepare(
        `INSERT INTO ${this.table}(id, created_at, last_accessed_at, access_count, salience)
         VALUES (?, ?, ?, 1, NULL)
         ON CONFLICT(id) DO UPDATE SET
           created_at = COALESCE(${this.table}.created_at, excluded.created_at),
           last_accessed_at = excluded.last_accessed_at,
           access_count = ${this.table}.access_count + 1`,
      )
      .run(id, at, at);
  }

  /**
   * Set createdAt / salience without touching access counters. Symmetric
   * with `InMemoryMemoryStatsStore.seed` so the `Memory` facade can
   * duck-type either backend.
   */
  seed(id: string, stats: Partial<MemoryStats>): void {
    // Fetch → merge → upsert. Two statements is fine here; seed runs at
    // most once per doc per lifetime.
    const existing = this.db
      .prepare(
        `SELECT created_at, last_accessed_at, access_count, salience
         FROM ${this.table} WHERE id = ?`,
      )
      .get(id) as
      | {
          created_at: number | null;
          last_accessed_at: number | null;
          access_count: number;
          salience: number | null;
        }
      | undefined;

    const merged = {
      // An existing created_at wins: rewriting a doc must not reset its age.
      created_at: existing?.created_at ?? stats.createdAt ?? null,
      last_accessed_at: existing?.last_accessed_at ?? stats.lastAccessedAt ?? null,
      access_count: existing?.access_count ?? stats.accessCount ?? 0,
      salience: stats.salience ?? existing?.salience ?? null,
    };

    this.db
      .prepare(
        `INSERT INTO ${this.table}(id, created_at, last_accessed_at, access_count, salience)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           created_at = excluded.created_at,
           last_accessed_at = excluded.last_accessed_at,
           access_count = excluded.access_count,
           salience = excluded.salience`,
      )
      .run(id, merged.created_at, merged.last_accessed_at, merged.access_count, merged.salience);
  }

  async delete(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(`DELETE FROM ${this.table} WHERE id = ?`);
    const tx = this.db.transaction(() => {
      for (const id of ids) stmt.run(id);
    });
    tx();
  }

  async count(): Promise<number> {
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM ${this.table}`).get() as { c: number };
    return row.c;
  }

  close(): void {
    /* shared pool */
  }
}

function rowToStats(row: {
  created_at: number | null;
  last_accessed_at: number | null;
  access_count: number;
  salience: number | null;
}): MemoryStats {
  const out: MemoryStats = { accessCount: row.access_count };
  if (row.created_at !== null) out.createdAt = row.created_at;
  if (row.last_accessed_at !== null) out.lastAccessedAt = row.last_accessed_at;
  if (row.salience !== null) out.salience = row.salience;
  return out;
}

export interface MemoryRankerWeights {
  /** Weight on similarity (from the inner retriever's score). */
  similarity?: number;
  /** Weight on recency decay term. */
  recency?: number;
  /** Weight on log(1 + accessCount). */
  frequency?: number;
  /** Weight on salience. */
  salience?: number;
}

export interface MemoryRankerRetrieverOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  retriever: Retriever<M>;
  stats: MemoryStatsStore;
  /**
   * Half-life for the recency term, in hours. `decay(Δh) = 0.5^(Δh/halfLifeHours)`.
   * Default 168h (one week). Tune per domain — chat memories decay faster
   * than reference material.
   */
  halfLifeHours?: number;
  weights?: MemoryRankerWeights;
  /** Fetch this many candidates from the inner retriever before re-scoring. */
  fetchK?: number;
  /** Final results to return after re-scoring. */
  k?: number;
  /**
   * When true (default) each returned doc is recorded as accessed, which
   * both updates counters and refreshes recency. Turn off for read-only
   * inspection paths.
   */
  recordAccessOnRead?: boolean;
  /**
   * Metadata key naming a hit's source (parent) id. Stats are seeded per
   * source, so a chunk hit must be looked up — and its access recorded — under
   * `metadata[sourceIdKey]`, not its own chunk id. Omitted → `doc.id`.
   */
  sourceIdKey?: string;
  /** Clock override, mainly for tests. */
  now?: () => number;
  name?: string;
}

const DEFAULT_WEIGHTS: Required<MemoryRankerWeights> = {
  similarity: 1.0,
  recency: 0.3,
  frequency: 0.1,
  salience: 0.4,
};

/**
 * Memory-aware re-scorer. Wraps any retriever and blends its similarity
 * score with recency, frequency, and salience — the four signals that
 * differentiate a memory store from a plain RAG index.
 *
 *   score = w_sim · sim
 *         + w_recency · 0.5^(ageHours / halfLifeHours)
 *         + w_freq · log(1 + accessCount) / log(1 + FREQ_NORM)
 *         + w_salience · salience
 *
 * Each term is normalized to roughly [0, 1] so the weights are meaningful
 * knobs, not raw scales. Docs missing stats fall back to zero for the
 * corresponding term rather than being penalized outright — a fresh doc
 * still gets full recency credit via `createdAt` defaulting to `now`.
 *
 * Access accounting is delegated to `MemoryStatsStore.recordAccess`. This
 * lets the caller persist counters wherever they want (in-memory, sqlite,
 * redis) without coupling the ranker to a backend.
 */
export class MemoryRankerRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly retriever: Retriever<M>;
  private readonly stats: MemoryStatsStore;
  private readonly halfLifeHours: number;
  private readonly weights: Required<MemoryRankerWeights>;
  private readonly fetchK: number;
  private readonly defaultK: number;
  private readonly recordAccessOnRead: boolean;
  private readonly sourceIdKey: string | undefined;
  private readonly now: () => number;

  constructor(opts: MemoryRankerRetrieverOptions<M>) {
    this.retriever = opts.retriever;
    this.stats = opts.stats;
    this.halfLifeHours = opts.halfLifeHours ?? 168;
    this.weights = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };
    this.fetchK = opts.fetchK ?? 20;
    this.defaultK = opts.k ?? 4;
    this.recordAccessOnRead = opts.recordAccessOnRead ?? true;
    this.sourceIdKey = opts.sourceIdKey;
    this.now = opts.now ?? (() => Date.now());
    this.name = opts.name ?? 'memory-ranker';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q = normalizeQuery(input);
    const limit = k ?? q.k ?? this.defaultK;
    const candidates = await this.retriever.getRelevantDocuments(q, this.fetchK);
    if (candidates.length === 0) return [];

    const ids = candidates.map((c, i) => this.statsIdOf(c) ?? `__idx_${i}`);
    const statsList = await this.stats.mget(ids);
    const now = this.now();

    const simMax = Math.max(...candidates.map((c) => c.score), 1e-9);
    const scored = candidates.map((hit, i) => {
      const st = statsList[i] ?? {};
      const simTerm = hit.score / simMax;
      const ageHours = Math.max(0, (now - (st.lastAccessedAt ?? st.createdAt ?? now)) / 3_600_000);
      const recencyTerm = Math.pow(0.5, ageHours / this.halfLifeHours);
      const freqTerm = Math.log(1 + (st.accessCount ?? 0)) / Math.log(1 + FREQ_NORM);
      const salienceTerm = clamp01(st.salience ?? 0);
      const score =
        this.weights.similarity * simTerm +
        this.weights.recency * recencyTerm +
        this.weights.frequency * Math.min(1, freqTerm) +
        this.weights.salience * salienceTerm;
      return { hit, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);

    if (this.recordAccessOnRead) {
      // Two chunks of one source must count as a single access.
      const accessed = new Set(top.map((s) => this.statsIdOf(s.hit)).filter((id) => !!id));
      await Promise.all([...accessed].map((id) => this.stats.recordAccess(id as string, now)));
    }

    return top.map((s) => ({
      doc: s.hit.doc,
      score: s.score,
      source: `${this.retriever.name}+${this.name}`,
      ...(s.hit.explain ? { explain: s.hit.explain } : {}),
    }));
  }

  private statsIdOf(hit: RetrievedDocument<M>): string | undefined {
    if (this.sourceIdKey) {
      const v = (hit.doc.metadata as Record<string, unknown> | undefined)?.[this.sourceIdKey];
      if (typeof v === 'string' && v.length > 0) return v;
    }
    return hit.doc.id;
  }
}

// Frequency normalization anchor: 100 accesses ⇒ freq term saturates near 1.
const FREQ_NORM = 100;

function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}
