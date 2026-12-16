import { PRINCIPALS_METADATA_KEY } from '../principals.js';
import { rankCandidates, trigrams } from '../search/fts/fuzzy.js';
import { parseQuery } from '../search/fts/query-parser.js';
import type { SynonymRegistry } from '../search/fts/synonyms.js';
import { queryTokenizerOptions, type TokenizerOptions, tokenize } from '../search/fts/tokenizer.js';
import type {
  FilterClause,
  IndexSchema,
  SearchIndex,
  SearchOptions,
  SearchResult,
} from '../search/types.js';
import {
  type PgPoolLike,
  type PgQueryable,
  ensurePgSchema,
  escapeLike,
  num,
  pgJson,
  pgText,
  qt,
  quoteIdent,
  withInitLock,
  withTx,
} from './client.js';
import { matchToTsquery } from './tsquery.js';

export interface PgFtsIndexOptions<T> {
  pool: PgPoolLike;
  schema?: string;
  index: IndexSchema<T>;
  tokenizer?: TokenizerOptions;
  synonyms?: SynonymRegistry;
  /** Epoch-ms / ISO string used for `boostRecent`; defaults to insert time. */
  getCreatedAt?: (doc: T) => number | string | undefined;
}

/** tsvector has four weight classes; fields map onto them in declaration order. */
const FTS_WEIGHT_CLASSES = ['A', 'B', 'C', 'D'] as const;

/** Where a stored doc keeps its access labels (`data` is the whole doc as jsonb). */
const PRINCIPALS_PATH = `data -> 'metadata' -> '${PRINCIPALS_METADATA_KEY}'`;

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Postgres full-text index with the same observable behaviour as the local
 * FTS5 `FtsSearchIndex`. Tokenization (Porter stem, CJK segmentation, stop
 * words) stays in the kernel; Postgres only stores the already-normalized
 * token string in a `simple`-config tsvector, so Chinese works without any
 * server-side parser extension.
 *
 * Ranking is `ts_rank_cd` (cover density) with per-field weight classes, not
 * BM25 — the hybrid layer fuses by rank, so the absolute scale doesn't matter.
 */
export class PgFtsIndex<T> implements SearchIndex<T> {
  private readonly pool: PgPoolLike;
  private readonly tDocs: string;
  private readonly tMeta: string;
  private readonly tTerms: string;
  private readonly name: string;
  private readonly indexSchema: IndexSchema<T>;
  private readonly indexedFields: IndexSchema<T>['fields'];
  private readonly metaFields: IndexSchema<T>['fields'];
  private readonly tokOpts: TokenizerOptions;
  private readonly queryTokOpts: TokenizerOptions;
  private readonly synonyms?: SynonymRegistry;
  private readonly getCreatedAt?: (doc: T) => number | string | undefined;
  private readonly schemaName?: string;
  private initP?: Promise<void>;

  constructor(opts: PgFtsIndexOptions<T>) {
    this.pool = opts.pool;
    this.schemaName = opts.schema;
    this.indexSchema = opts.index;
    this.tokOpts = opts.tokenizer ?? {};
    this.queryTokOpts = queryTokenizerOptions(this.tokOpts);
    this.synonyms = opts.synonyms;
    this.getCreatedAt = opts.getCreatedAt;
    this.indexedFields = opts.index.fields.filter((f) => f.tokenize !== false);
    this.metaFields = opts.index.fields.filter((f) => f.tokenize === false);
    if (this.indexedFields.length === 0) {
      throw new Error('schema must have at least one tokenizable field');
    }
    if (this.indexedFields.length > 4) {
      throw new Error('PgFtsIndex: at most 4 tokenizable fields (tsvector has 4 weight classes)');
    }
    this.name = opts.index.name;
    this.tDocs = qt(opts.schema, `${this.name}_docs`);
    this.tMeta = qt(opts.schema, `${this.name}_meta`);
    this.tTerms = qt(opts.schema, `${this.name}_terms`);
  }

  init(): Promise<void> {
    this.initP ??= this.doInit();
    return this.initP;
  }

  private async doInit(): Promise<void> {
    await withInitLock(this.pool, async (q) => {
      await ensurePgSchema(q, this.schemaName);
      await q.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      await q.query(`CREATE TABLE IF NOT EXISTS ${this.tDocs} (
        doc_id text PRIMARY KEY,
        data jsonb NOT NULL,
        tsv tsvector NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
      await q.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_docs_tsv`)} ON ${this.tDocs} USING gin (tsv)`,
      );
      await q.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_docs_created`)} ON ${this.tDocs} (created_at DESC)`,
      );
      // Serves the principals pre-filter (`?|` needs the default jsonb_ops class).
      await q.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_docs_principals`)} ON ${this.tDocs} USING gin ((${PRINCIPALS_PATH}))`,
      );
      await q.query(`CREATE TABLE IF NOT EXISTS ${this.tMeta} (
        doc_id text NOT NULL REFERENCES ${this.tDocs}(doc_id) ON DELETE CASCADE,
        field text NOT NULL,
        value text NOT NULL,
        PRIMARY KEY (doc_id, field, value)
      )`);
      await q.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_meta_fv`)} ON ${this.tMeta}(field, value)`,
      );
      await q.query(
        `CREATE TABLE IF NOT EXISTS ${this.tTerms} (term text PRIMARY KEY, refs integer NOT NULL DEFAULT 0)`,
      );
      await q.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_terms_trgm`)} ON ${this.tTerms} USING gin (term gin_trgm_ops)`,
      );
    });
  }

  // ---- write path -------------------------------------------------------

  async add(doc: T): Promise<void> {
    await this.addMany([doc]);
  }

  async update(doc: T): Promise<void> {
    await this.add(doc);
  }

  async addMany(docs: T[]): Promise<void> {
    await this.init();
    if (docs.length === 0) return;
    // Last occurrence of a repeated id wins, same as add() in sequence.
    const byId = new Map(docs.map((d) => [this.indexSchema.getId(d), d] as const));
    await withTx(this.pool, async (q) => {
      await this.removeInternal(q, [...byId.keys()]);
      const docRows: unknown[][] = [];
      const metaRows: unknown[][] = [];
      const termRefs = new Map<string, number>();
      for (const [id, doc] of byId) {
        const parts: string[] = [];
        const rawTerms = new Set<string>();
        for (const f of this.indexedFields) {
          const toks = tokenize(this.indexSchema.getField(doc, f.name) ?? '', this.tokOpts);
          for (const t of toks) rawTerms.add(t.raw);
          parts.push(toks.map((t) => t.text).join(' '));
        }
        docRows.push([pgText(id), pgJson(doc), this.weightedTsv(parts), this.toTimestamp(doc)]);
        for (const f of this.metaFields) {
          const v = this.indexSchema.getField(doc, f.name);
          if (v != null && v !== '') metaRows.push([pgText(id), f.name, pgText(String(v))]);
        }
        for (const t of rawTerms) termRefs.set(t, (termRefs.get(t) ?? 0) + 1);
      }
      // tsv is built server-side from a token string + weight classes.
      await this.insertDocs(q, docRows);
      if (metaRows.length > 0) {
        const params: unknown[] = [];
        const tuples = metaRows.map((r) => {
          params.push(...r);
          const n = params.length;
          return `($${n - 2}, $${n - 1}, $${n})`;
        });
        await q.query(
          `INSERT INTO ${this.tMeta}(doc_id, field, value) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`,
          params,
        );
      }
      await this.bumpTerms(q, termRefs, +1);
    });
  }

  /** Encode per-field token strings as `tok:A tok:B ...` weight-class input. */
  private weightedTsv(parts: string[]): string {
    return JSON.stringify(parts);
  }

  private toTimestamp(doc: T): string {
    const v = this.getCreatedAt?.(doc);
    if (v == null) return new Date().toISOString();
    const d = typeof v === 'number' ? new Date(v) : new Date(v);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }

  private async insertDocs(q: PgQueryable, rows: unknown[][]): Promise<void> {
    const classes = FTS_WEIGHT_CLASSES.slice(0, this.indexedFields.length);
    const tsvExpr = (ph: string): string =>
      classes
        .map(
          (cls, i) =>
            `setweight(to_tsvector('simple', coalesce(${ph}::jsonb->>${i}, '')), '${cls}')`,
        )
        .join(' || ');
    const per = 5000;
    for (let i = 0; i < rows.length; i += per) {
      const params: unknown[] = [];
      const tuples = rows.slice(i, i + per).map((r) => {
        params.push(r[0], r[1], r[2], r[3]);
        const n = params.length;
        return `($${n - 3}, $${n - 2}::jsonb, ${tsvExpr(`$${n - 1}`)}, $${n}::timestamptz)`;
      });
      await q.query(
        `INSERT INTO ${this.tDocs}(doc_id, data, tsv, created_at) VALUES ${tuples.join(', ')}`,
        params,
      );
    }
  }

  async remove(id: string): Promise<void> {
    await this.init();
    await withTx(this.pool, (q) => this.removeInternal(q, [id]));
  }

  private async removeInternal(q: PgQueryable, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const { rows } = await q.query<{ doc_id: string; data: T }>(
      `DELETE FROM ${this.tDocs} WHERE doc_id = ANY($1::text[]) RETURNING doc_id, data`,
      [ids.map(pgText)],
    );
    if (rows.length === 0) return;
    const termRefs = new Map<string, number>();
    for (const r of rows) {
      const seen = new Set<string>();
      for (const f of this.indexedFields) {
        for (const t of tokenize(this.indexSchema.getField(r.data, f.name) ?? '', this.tokOpts)) {
          seen.add(t.raw);
        }
      }
      for (const t of seen) termRefs.set(t, (termRefs.get(t) ?? 0) + 1);
    }
    await this.bumpTerms(q, termRefs, -1);
  }

  private async bumpTerms(q: PgQueryable, refs: Map<string, number>, sign: 1 | -1): Promise<void> {
    if (refs.size === 0) return;
    const terms = [...refs.keys()].map(pgText);
    const deltas = [...refs.values()].map((n) => n * sign);
    await q.query(
      `INSERT INTO ${this.tTerms}(term, refs)
         SELECT t, d FROM unnest($1::text[], $2::int[]) AS u(t, d)
       ON CONFLICT (term) DO UPDATE SET refs = ${this.tTerms}.refs + EXCLUDED.refs`,
      [terms, deltas],
    );
    if (sign < 0) await q.query(`DELETE FROM ${this.tTerms} WHERE refs <= 0`);
  }
  // __CONTINUE_FTS__
  // ---- read path --------------------------------------------------------

  async search(options: SearchOptions): Promise<SearchResult<T>[]> {
    await this.init();
    const parse = (q: string) =>
      parseQuery(q, {
        synonyms: this.synonyms,
        defaultOp: options.defaultOp,
        tokenizer: this.queryTokOpts,
      });
    const parsed = parse(options.query);
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;
    const hasFilters = !!options.filters && options.filters.length > 0;

    if (parsed.empty) {
      return hasFilters || options.principals !== undefined
        ? this.searchFiltersOnly(options.filters ?? [], options.principals, limit, offset)
        : [];
    }

    let results = await this.runFts(parsed.match, options, limit, offset);
    if (results.length === 0 && options.fuzzy) {
      const corrected = await this.didYouMean(options.query);
      if (corrected && corrected !== options.query) {
        const reparsed = parse(corrected);
        if (!reparsed.empty) results = await this.runFts(reparsed.match, options, limit, offset);
      }
    }
    return results;
  }

  private async runFts(
    match: string,
    options: SearchOptions,
    limit: number,
    offset: number,
  ): Promise<SearchResult<T>[]> {
    const tsq = matchToTsquery(match);
    if (!tsq) return [];
    // ts_rank_cd weight array is ordered {D, C, B, A}; keep it within [0, 1].
    const ws = this.indexedFields.map((f) => Math.max(0, f.weight));
    const top = Math.max(...ws, Number.EPSILON);
    const arr = [3, 2, 1, 0].map((i) => ((ws[i] ?? 0) / top).toFixed(4));
    const params: unknown[] = [tsq];
    const boost = options.boostRecent ?? 0;
    let score = `ts_rank_cd('{${arr.join(',')}}', d.tsv, q.query)`;
    if (boost > 0) {
      params.push(boost);
      score = `(${score}) / (1.0 + extract(epoch FROM (now() - d.created_at)) / 86400.0 * $${params.length}::float8)`;
    }
    const filt = this.allFilters(options.filters, options.principals, params);
    params.push(limit, offset);
    const sql = `
      SELECT d.doc_id, d.data, ${score} AS score
        FROM ${this.tDocs} d, to_tsquery('simple', $1) AS q(query)
       WHERE d.tsv @@ q.query ${filt ? `AND ${filt}` : ''}
       ORDER BY score DESC, d.doc_id
       LIMIT $${params.length - 1} OFFSET $${params.length}`;
    try {
      const { rows } = await this.pool.query<{ doc_id: string; data: T; score: number }>(
        sql,
        params,
      );
      return rows.map((r) => this.toResult(r, options));
    } catch (e) {
      // Same contract as the SQLite index: a malformed MATCH yields no hits.
      if ((e as { code?: string }).code === '42601') return [];
      throw e;
    }
  }

  private async searchFiltersOnly(
    filters: FilterClause[],
    principals: readonly string[] | undefined,
    limit: number,
    offset: number,
  ): Promise<SearchResult<T>[]> {
    const params: unknown[] = [];
    const filt = this.allFilters(filters, principals, params);
    if (!filt) return [];
    params.push(limit, offset);
    const { rows } = await this.pool.query<{ doc_id: string; data: T }>(
      `SELECT d.doc_id, d.data FROM ${this.tDocs} d WHERE ${filt}
        ORDER BY d.created_at DESC, d.doc_id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return rows.map((r) => ({ id: r.doc_id, doc: r.data, score: 0 }));
  }

  /** Metadata-field filters AND the principals pre-filter, as one WHERE fragment. */
  private allFilters(
    filters: FilterClause[] | undefined,
    principals: readonly string[] | undefined,
    params: unknown[],
  ): string {
    const parts: string[] = [];
    const meta = this.filterSql(filters, params);
    if (meta) parts.push(meta);
    const acl = this.principalsSql(principals, params);
    if (acl) parts.push(acl);
    return parts.join(' AND ');
  }

  /**
   * Access pre-filter. Key absent → legacy doc, not filtered; key present → must
   * share a label. A non-array value fails closed, matching `passesPrincipals`.
   */
  private principalsSql(principals: readonly string[] | undefined, params: unknown[]): string {
    if (principals === undefined) return '';
    params.push(principals.map(pgText));
    const p = `d.${PRINCIPALS_PATH}`;
    return (
      `(NOT (d.data -> 'metadata' ? '${PRINCIPALS_METADATA_KEY}')` +
      ` OR (jsonb_typeof(${p}) = 'array' AND (${p}) ?| $${params.length}::text[]))`
    );
  }

  private toResult(
    r: { doc_id: string; data: T; score: number },
    options: SearchOptions,
  ): SearchResult<T> {
    const out: SearchResult<T> = { id: r.doc_id, doc: r.data, score: Number(r.score) };
    if (options.highlight) out.highlights = this.highlight(r.data, options.query);
    return out;
  }

  /** Metadata-field filters; non-metadata fields are ignored (same as SQLite). */
  private filterSql(filters: FilterClause[] | undefined, params: unknown[]): string {
    if (!filters || filters.length === 0) return '';
    const bind = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };
    const parts: string[] = [];
    for (const f of filters) {
      if (!this.metaFields.some((m) => m.name === f.field)) continue;
      const sub = (cond: string): string =>
        `d.doc_id ${f.op === '!=' ? 'NOT IN' : 'IN'} (SELECT doc_id FROM ${this.tMeta} WHERE field = ${bind(f.field)} AND ${cond})`;
      if (f.op === '=' || f.op === '!=') {
        parts.push(sub(`value = ${bind(String(f.value))}`));
      } else if (f.op === 'in') {
        const arr = (Array.isArray(f.value) ? f.value : [String(f.value)]).map(String);
        parts.push(arr.length === 0 ? 'FALSE' : sub(`value = ANY(${bind(arr)}::text[])`));
      } else if (f.op === 'range') {
        const v = f.value as { min?: string; max?: string };
        const cond: string[] = [];
        if (v.min != null) cond.push(`value >= ${bind(v.min)}`);
        if (v.max != null) cond.push(`value <= ${bind(v.max)}`);
        parts.push(sub(cond.length > 0 ? cond.join(' AND ') : 'TRUE'));
      }
    }
    return parts.join(' AND ');
  }

  private highlight(doc: T, query: string): Record<string, string> {
    const out: Record<string, string> = {};
    const raws = [
      ...new Set(tokenize(query, { ...this.queryTokOpts, stem: false }).map((t) => t.raw)),
    ].filter((t) => t.length > 0);
    if (raws.length === 0) return out;
    const pattern = new RegExp(`(${raws.map(escapeRegex).join('|')})`, 'giu');
    for (const f of this.indexedFields) {
      out[f.name] = (this.indexSchema.getField(doc, f.name) ?? '').replace(
        pattern,
        '<mark>$1</mark>',
      );
    }
    return out;
  }

  async suggest(prefix: string, limit = 10): Promise<string[]> {
    await this.init();
    const p = prefix.toLowerCase().trim();
    if (!p) return [];
    const { rows } = await this.pool.query<{ term: string }>(
      `SELECT term FROM ${this.tTerms} WHERE term LIKE $1 ORDER BY refs DESC, term LIMIT $2`,
      [`${escapeLike(p)}%`, limit],
    );
    return rows.map((r) => r.term);
  }

  async didYouMean(query: string): Promise<string | null> {
    await this.init();
    const raws = tokenize(query, { ...this.queryTokOpts, stem: false })
      .map((t) => t.raw)
      .filter((r) => r.length >= 3);
    if (raws.length === 0) return null;
    let changed = false;
    const fixed: string[] = [];
    for (const raw of raws) {
      const hit = await this.pool.query(`SELECT 1 FROM ${this.tTerms} WHERE term = $1 LIMIT 1`, [
        raw,
      ]);
      if (hit.rows.length > 0) {
        fixed.push(raw);
        continue;
      }
      const { rows } = await this.pool.query<{ term: string; sim: number }>(
        `SELECT term, similarity(term, $1) AS sim FROM ${this.tTerms}
          WHERE term % $1 ORDER BY sim DESC LIMIT 50`,
        [raw],
      );
      const cands = new Map(
        rows.map((r) => [r.term, Math.round(Number(r.sim) * trigrams(raw).length)]),
      );
      const best = rankCandidates(raw, cands)[0];
      if (best && best.distance > 0) {
        fixed.push(best.term);
        changed = true;
      } else {
        fixed.push(raw);
      }
    }
    return changed ? fixed.join(' ') : null;
  }

  async count(): Promise<number> {
    await this.init();
    const { rows } = await this.pool.query<{ c: unknown }>(
      `SELECT count(*) AS c FROM ${this.tDocs}`,
    );
    return num(rows[0]?.c ?? 0);
  }

  close(): void {
    /* the pool is owned by the facade */
  }
}
