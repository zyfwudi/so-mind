import { PRINCIPALS_METADATA_KEY } from '../../principals.js';
import { openDatabase, type SqliteDatabase, type SqliteStatement } from '../../shared/sqlite-driver.js';
import { configureConnection } from '../../shared/sqlite-store.js';
import type {
  FieldDef,
  FilterClause,
  IndexSchema,
  SearchIndex,
  SearchOptions,
  SearchResult,
} from '../types.js';
import { parseQuery } from './query-parser.js';
import type { SynonymRegistry } from './synonyms.js';
import {
  DEFAULT_STOPWORDS_VERSION,
  preprocessForIndex,
  queryTokenizerOptions,
  tokenize,
  type TokenizerOptions,
} from './tokenizer.js';
import { rankCandidates, trigrams } from './fuzzy.js';

export interface FtsIndexOptions<T> {
  schema: IndexSchema<T>;
  dbPath: string;
  synonyms?: SynonymRegistry;
  tokenizer?: TokenizerOptions;
  getCreatedAt?: (doc: T) => number | string | undefined;
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class FtsSearchIndex<T> implements SearchIndex<T> {
  private db: SqliteDatabase;
  private schema: IndexSchema<T>;
  private synonyms?: SynonymRegistry;
  private tokenOpts: TokenizerOptions;
  private queryTokenOpts: TokenizerOptions;
  private getCreatedAt?: (doc: T) => number | string | undefined;

  private indexedFields: FieldDef[];
  private metaFields: FieldDef[];

  private name: string;
  private tDocs: string;
  private tFts: string;
  private tMeta: string;
  private tTerms: string;
  private tTermsFts: string;

  private stmtInsertDoc!: SqliteStatement;
  private stmtInsertFts!: SqliteStatement;
  private stmtInsertMeta!: SqliteStatement;
  private stmtBumpTerm!: SqliteStatement;
  private stmtDecTerm!: SqliteStatement;
  private stmtGetDocRowid!: SqliteStatement;
  private stmtDeleteDoc!: SqliteStatement;
  private stmtDeleteFts!: SqliteStatement;
  private stmtDeleteMeta!: SqliteStatement;
  private stmtCount!: SqliteStatement;

  constructor(opts: FtsIndexOptions<T>) {
    this.schema = opts.schema;
    this.synonyms = opts.synonyms;
    this.tokenOpts = opts.tokenizer ?? {};
    this.queryTokenOpts = queryTokenizerOptions(this.tokenOpts);
    this.getCreatedAt = opts.getCreatedAt;

    this.indexedFields = opts.schema.fields.filter((f) => f.tokenize !== false);
    this.metaFields = opts.schema.fields.filter((f) => f.tokenize === false);
    if (this.indexedFields.length === 0) {
      throw new Error('schema must have at least one tokenizable field');
    }

    this.name = opts.schema.name;
    this.tDocs = quoteIdent(`${this.name}_docs`);
    this.tFts = quoteIdent(`${this.name}_fts`);
    this.tMeta = quoteIdent(`${this.name}_meta`);
    this.tTerms = quoteIdent(`${this.name}_terms`);
    this.tTermsFts = quoteIdent(`${this.name}_terms_fts`);

    const entry = openDatabase(opts.dbPath);
    this.db = entry.db;
    configureConnection(this.db);
    this.initSchema();
    this.prepareStatements();
    this.retokenizeIfChanged();
  }

  /**
   * Index and query must tokenize alike, so a store written one way (bigram,
   * or an older stopword list) and opened another (jieba, new stopwords) would
   * silently stop matching. Persist the tokenizer identity and, on change,
   * rebuild the FTS rows + term table from the stored docs in one transaction.
   * A store with no fingerprint predates this check: bigram + stopwords v1.
   */
  private retokenizeIfChanged(): void {
    const seg = this.tokenOpts.segmenterId ?? (this.tokenOpts.segmentCJK ? 'custom' : 'bigram');
    // Stopwords change what is indexed too; a caller-supplied set has no
    // stable identity, so it is treated like a custom segmenter.
    const stop = this.tokenOpts.stopwords ? 'custom' : `default@${DEFAULT_STOPWORDS_VERSION}`;
    const want = seg === 'custom' || stop === 'custom' ? 'custom' : `${seg}|stop=${stop}`;
    const legacy = 'bigram|stop=default@1';
    const tInfo = quoteIdent(`${this.name}_fts_info`);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${tInfo} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    );
    const readFingerprint = (): string =>
      (
        this.db.prepare(`SELECT value FROM ${tInfo} WHERE key = 'tokenizer'`).get() as
          | { value: string }
          | undefined
      )?.value ?? legacy;
    const writeFingerprint = (): void => {
      this.db
        .prepare(`INSERT OR REPLACE INTO ${tInfo}(key, value) VALUES ('tokenizer', ?)`)
        .run(want);
    };
    // A custom tokenizer has no stable identity; never rebuild on its behalf.
    if (want === 'custom') return;
    if (readFingerprint() === want) return;
    // Empty index: nothing to re-tokenize, just stamp it.
    if (this.count() === 0) {
      writeFingerprint();
      return;
    }
    // IMMEDIATE takes the write lock up front so concurrent hook processes
    // serialize here (busy_timeout) instead of failing a deferred upgrade; the
    // re-check makes the loser a no-op.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (readFingerprint() !== want) {
        const docs = this.db.prepare(`SELECT rowid, data FROM ${this.tDocs}`).all() as Array<{
          rowid: number;
          data: string;
        }>;
        this.db.exec(`DELETE FROM ${this.tFts}; DELETE FROM ${this.tTerms};`);
        for (const d of docs) {
          const doc = JSON.parse(d.data) as T;
          const values: unknown[] = [];
          const rawTerms = new Set<string>();
          for (const f of this.indexedFields) {
            const toks = tokenize(this.schema.getField(doc, f.name) ?? '', this.tokenOpts);
            for (const t of toks) rawTerms.add(t.raw);
            values.push(toks.map((t) => t.text).join(' '));
          }
          this.stmtInsertFts.run(d.rowid, ...values);
          for (const t of rawTerms) this.stmtBumpTerm.run(t);
        }
        writeFingerprint();
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private initSchema(): void {
    const cols = this.indexedFields.map((f) => quoteIdent(f.name)).join(', ');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.tDocs} (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT UNIQUE NOT NULL,
        data TEXT NOT NULL,
        created_at REAL NOT NULL DEFAULT (julianday('now'))
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS ${this.tFts} USING fts5(
        ${cols},
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS ${this.tMeta} (
        doc_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (doc_id, field, value)
      );
      CREATE INDEX IF NOT EXISTS ${quoteIdent(`${this.name}_meta_fv`)}
        ON ${this.tMeta}(field, value);
      CREATE TABLE IF NOT EXISTS ${this.tTerms} (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        term TEXT UNIQUE NOT NULL,
        refs INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS ${this.tTermsFts} USING fts5(
        term, tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS ${quoteIdent(`${this.name}_terms_ai`)}
        AFTER INSERT ON ${this.tTerms}
        BEGIN INSERT INTO ${this.tTermsFts}(rowid, term) VALUES (new.rowid, new.term); END;
      CREATE TRIGGER IF NOT EXISTS ${quoteIdent(`${this.name}_terms_ad`)}
        AFTER DELETE ON ${this.tTerms}
        BEGIN DELETE FROM ${this.tTermsFts} WHERE rowid = old.rowid; END;
    `);
  }

  private prepareStatements(): void {
    const cols = this.indexedFields.map((f) => quoteIdent(f.name)).join(', ');
    const ph = this.indexedFields.map(() => '?').join(', ');

    this.stmtInsertDoc = this.db.prepare(
      `INSERT INTO ${this.tDocs}(doc_id, data, created_at) VALUES (?, ?, ?)`,
    );
    this.stmtInsertFts = this.db.prepare(
      `INSERT INTO ${this.tFts}(rowid, ${cols}) VALUES (?, ${ph})`,
    );
    this.stmtInsertMeta = this.db.prepare(
      `INSERT OR IGNORE INTO ${this.tMeta}(doc_id, field, value) VALUES (?, ?, ?)`,
    );
    this.stmtBumpTerm = this.db.prepare(
      `INSERT INTO ${this.tTerms}(term, refs) VALUES (?, 1)
       ON CONFLICT(term) DO UPDATE SET refs = refs + 1`,
    );
    this.stmtDecTerm = this.db.prepare(
      `UPDATE ${this.tTerms} SET refs = refs - 1 WHERE term = ?`,
    );
    this.stmtGetDocRowid = this.db.prepare(
      `SELECT rowid FROM ${this.tDocs} WHERE doc_id = ?`,
    );
    this.stmtDeleteDoc = this.db.prepare(`DELETE FROM ${this.tDocs} WHERE doc_id = ?`);
    this.stmtDeleteFts = this.db.prepare(`DELETE FROM ${this.tFts} WHERE rowid = ?`);
    this.stmtDeleteMeta = this.db.prepare(`DELETE FROM ${this.tMeta} WHERE doc_id = ?`);
    this.stmtCount = this.db.prepare(`SELECT COUNT(*) AS c FROM ${this.tDocs}`);
  }

  add(doc: T): void {
    const tx = this.db.transaction(() => this.addInternal(doc));
    tx();
  }

  addMany(docs: T[]): void {
    const tx = this.db.transaction(() => {
      for (const d of docs) this.addInternal(d);
    });
    tx();
  }

  private addInternal(doc: T): void {
    const id = this.schema.getId(doc);
    this.removeInternal(id);

    const createdRaw = this.getCreatedAt?.(doc);
    const createdJulian = this.toJulian(createdRaw);
    const r = this.stmtInsertDoc.run(id, JSON.stringify(doc), createdJulian);
    const rowid = Number(r.lastInsertRowid);

    const values: unknown[] = [];
    const rawTerms = new Set<string>();
    for (const f of this.indexedFields) {
      const raw = this.schema.getField(doc, f.name) ?? '';
      const toks = tokenize(raw, this.tokenOpts);
      for (const t of toks) rawTerms.add(t.raw);
      values.push(toks.map((t) => t.text).join(' '));
    }
    this.stmtInsertFts.run(rowid, ...values);

    for (const f of this.metaFields) {
      const v = this.schema.getField(doc, f.name);
      if (v != null && v !== '') this.stmtInsertMeta.run(id, f.name, String(v));
    }

    for (const t of rawTerms) this.stmtBumpTerm.run(t);
    this.gcTerms();
  }

  private toJulian(value: number | string | undefined): number {
    if (value == null) return this.nowJulian();
    if (typeof value === 'number') {
      const row = this.db
        .prepare('SELECT julianday(?, \'unixepoch\') AS j')
        .get(Math.floor(value / 1000)) as { j: number };
      return row.j;
    }
    const row = this.db.prepare('SELECT julianday(?) AS j').get(value) as { j: number };
    return row.j ?? this.nowJulian();
  }

  private nowJulian(): number {
    const row = this.db.prepare("SELECT julianday('now') AS j").get() as { j: number };
    return row.j;
  }

  remove(id: string): void {
    const tx = this.db.transaction(() => this.removeInternal(id));
    tx();
  }

  private removeInternal(id: string): void {
    const row = this.stmtGetDocRowid.get(id) as { rowid: number } | undefined;
    if (!row) return;
    const existing = this.db
      .prepare(`SELECT data FROM ${this.tDocs} WHERE rowid = ?`)
      .get(row.rowid) as { data: string } | undefined;
    if (existing) {
      const doc = JSON.parse(existing.data) as T;
      const seen = new Set<string>();
      for (const f of this.indexedFields) {
        const raw = this.schema.getField(doc, f.name) ?? '';
        for (const t of tokenize(raw, this.tokenOpts)) seen.add(t.raw);
      }
      for (const t of seen) this.stmtDecTerm.run(t);
    }
    this.stmtDeleteFts.run(row.rowid);
    this.stmtDeleteDoc.run(id);
    this.stmtDeleteMeta.run(id);
    this.gcTerms();
  }

  private gcTerms(): void {
    this.db.exec(`DELETE FROM ${this.tTerms} WHERE refs <= 0`);
  }

  update(doc: T): void {
    this.add(doc);
  }

  search(options: SearchOptions): SearchResult<T>[] {
    const parsed = parseQuery(options.query, {
      synonyms: this.synonyms,
      defaultOp: options.defaultOp,
      tokenizer: this.queryTokenOpts,
    });
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;

    if (
      parsed.empty &&
      (!options.filters || options.filters.length === 0) &&
      options.principals === undefined
    ) {
      return [];
    }

    const useFuzzy = parsed.empty && options.fuzzy ? false : Boolean(options.fuzzy);
    if (
      parsed.empty &&
      ((options.filters && options.filters.length > 0) || options.principals !== undefined)
    ) {
      return this.searchFiltersOnly(options.filters ?? [], options.principals, limit, offset);
    }

    let results = this.runFtsSearch(parsed.match, options, limit, offset);
    if (results.length === 0 && useFuzzy) {
      const corrected = this.didYouMean(options.query);
      if (corrected && corrected !== options.query) {
        const reparsed = parseQuery(corrected, {
          synonyms: this.synonyms,
          defaultOp: options.defaultOp,
          tokenizer: this.queryTokenOpts,
        });
        if (!reparsed.empty) results = this.runFtsSearch(reparsed.match, options, limit, offset);
      }
    }
    return results;
  }

  private runFtsSearch(
    match: string,
    options: SearchOptions,
    limit: number,
    offset: number,
  ): SearchResult<T>[] {
    const weights = this.indexedFields.map((f) => f.weight).join(', ');
    const fts = this.tFts;
    const boost = options.boostRecent ?? 0;
    const scoreExpr =
      boost > 0
        ? `(-bm25(${fts}, ${weights})) * (1.0 / (1.0 + (julianday('now') - d.created_at) * ${boost}))`
        : `-bm25(${fts}, ${weights})`;

    const filterSql = this.allFilters(options.filters, options.principals);
    const params: unknown[] = [match, ...filterSql.params, limit, offset];

    const sql = `
      SELECT d.doc_id, d.data, ${scoreExpr} AS score
      FROM ${fts}
      JOIN ${this.tDocs} d ON d.rowid = ${fts}.rowid
      WHERE ${fts} MATCH ?
      ${filterSql.where ? `AND ${filterSql.where}` : ''}
      ORDER BY score DESC
      LIMIT ? OFFSET ?
    `;

    let rows: Array<{ doc_id: string; data: string; score: number }>;
    try {
      rows = this.db.prepare(sql).all(...params) as Array<{
        doc_id: string;
        data: string;
        score: number;
      }>;
    } catch {
      return [];
    }

    return rows.map((r) => {
      const doc = JSON.parse(r.data) as T;
      const result: SearchResult<T> = { id: r.doc_id, doc, score: r.score };
      if (options.highlight) result.highlights = this.highlight(doc, options.query);
      return result;
    });
  }

  private searchFiltersOnly(
    filters: FilterClause[],
    principals: readonly string[] | undefined,
    limit: number,
    offset: number,
  ): SearchResult<T>[] {
    const filterSql = this.allFilters(filters, principals);
    if (!filterSql.where) return [];
    const sql = `
      SELECT d.doc_id, d.data, 0.0 AS score
      FROM ${this.tDocs} d
      WHERE ${filterSql.where}
      ORDER BY d.created_at DESC
      LIMIT ? OFFSET ?
    `;
    const rows = this.db.prepare(sql).all(...filterSql.params, limit, offset) as Array<{
      doc_id: string;
      data: string;
      score: number;
    }>;
    return rows.map((r) => ({
      id: r.doc_id,
      doc: JSON.parse(r.data) as T,
      score: r.score,
    }));
  }

  /** Metadata-field filters AND the principals pre-filter, as one WHERE fragment. */
  private allFilters(
    filters: FilterClause[] | undefined,
    principals: readonly string[] | undefined,
  ): { where: string; params: unknown[] } {
    const meta = this.buildFilterSQL(filters, 'd.doc_id');
    const acl = this.principalsSql(principals);
    const parts = [meta.where, acl.where].filter((w) => w !== '');
    return { where: parts.join(' AND '), params: [...meta.params, ...acl.params] };
  }

  /**
   * Access pre-filter. Key absent → legacy doc, not filtered; key present → must
   * share a label. A non-array value fails closed (`json_each` over a non-array
   * yields its scalar, so the type guard is explicit), matching `passesPrincipals`.
   */
  private principalsSql(principals: readonly string[] | undefined): {
    where: string;
    params: unknown[];
  } {
    if (principals === undefined) return { where: '', params: [] };
    const path = `$.metadata.${PRINCIPALS_METADATA_KEY}`;
    const marks = principals.map(() => '?').join(', ');
    const member =
      principals.length === 0
        ? '0'
        : `EXISTS (SELECT 1 FROM json_each(d.data, '${path}') WHERE value IN (${marks}))`;
    return {
      where:
        `(json_type(d.data, '${path}') IS NULL` +
        ` OR (json_type(d.data, '${path}') = 'array' AND ${member}))`,
      params: [...principals],
    };
  }

  private buildFilterSQL(
    filters: FilterClause[] | undefined,
    docIdRef: string,
  ): { where: string; params: unknown[] } {
    if (!filters || filters.length === 0) return { where: '', params: [] };
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const f of filters) {
      const isMeta = this.metaFields.some((m) => m.name === f.field);
      if (!isMeta) continue;
      if (f.op === '=') {
        parts.push(
          `${docIdRef} IN (SELECT doc_id FROM ${this.tMeta} WHERE field = ? AND value = ?)`,
        );
        params.push(f.field, String(f.value));
      } else if (f.op === '!=') {
        parts.push(
          `${docIdRef} NOT IN (SELECT doc_id FROM ${this.tMeta} WHERE field = ? AND value = ?)`,
        );
        params.push(f.field, String(f.value));
      } else if (f.op === 'in') {
        const arr = Array.isArray(f.value) ? f.value : [String(f.value)];
        if (arr.length === 0) {
          parts.push('1 = 0');
          continue;
        }
        const placeholders = arr.map(() => '?').join(', ');
        parts.push(
          `${docIdRef} IN (SELECT doc_id FROM ${this.tMeta} WHERE field = ? AND value IN (${placeholders}))`,
        );
        params.push(f.field, ...arr.map((v) => String(v)));
      } else if (f.op === 'range') {
        const v = f.value as { min?: string; max?: string };
        const cond: string[] = [];
        const sub: unknown[] = [f.field];
        if (v.min != null) {
          cond.push('value >= ?');
          sub.push(v.min);
        }
        if (v.max != null) {
          cond.push('value <= ?');
          sub.push(v.max);
        }
        const where = cond.length > 0 ? cond.join(' AND ') : '1 = 1';
        parts.push(
          `${docIdRef} IN (SELECT doc_id FROM ${this.tMeta} WHERE field = ? AND ${where})`,
        );
        params.push(...sub);
      }
    }
    return { where: parts.join(' AND '), params };
  }

  private highlight(doc: T, query: string): Record<string, string> {
    const out: Record<string, string> = {};
    const tokens = tokenize(query, { ...this.queryTokenOpts, stem: false });
    const rawTerms = Array.from(new Set(tokens.map((t) => t.raw))).filter((t) => t.length > 0);
    if (rawTerms.length === 0) return out;
    const pattern = new RegExp(
      `(${rawTerms.map(escapeRegex).join('|')})`,
      'giu',
    );
    for (const f of this.indexedFields) {
      const raw = this.schema.getField(doc, f.name) ?? '';
      out[f.name] = raw.replace(pattern, '<mark>$1</mark>');
    }
    return out;
  }

  suggest(prefix: string, limit = 10): string[] {
    const p = prefix.toLowerCase().trim();
    if (!p) return [];
    const rows = this.db
      .prepare(
        `SELECT term, refs FROM ${this.tTerms} WHERE term LIKE ? ORDER BY refs DESC, term LIMIT ?`,
      )
      .all(`${p}%`, limit) as Array<{ term: string; refs: number }>;
    return rows.map((r) => r.term);
  }

  didYouMean(query: string): string | null {
    const toks = tokenize(query, { ...this.queryTokenOpts, stem: false });
    const candidates = new Map<string, number>();
    const inputRaws: string[] = [];
    for (const t of toks) {
      if (t.raw.length < 3) continue;
      inputRaws.push(t.raw);
      const grams = trigrams(t.raw);
      const seen = new Set<string>();
      for (const g of grams) {
        const rows = this.db
          .prepare(`SELECT term FROM ${this.tTermsFts} WHERE ${this.tTermsFts} MATCH ?`)
          .all(g) as Array<{ term: string }>;
        for (const r of rows) {
          if (seen.has(r.term)) continue;
          seen.add(r.term);
          candidates.set(r.term, (candidates.get(r.term) ?? 0) + 1);
        }
      }
    }
    if (inputRaws.length === 0 || candidates.size === 0) return null;

    const corrections: string[] = [];
    let changed = false;
    for (const raw of inputRaws) {
      const direct = this.db
        .prepare(`SELECT 1 FROM ${this.tTerms} WHERE term = ? LIMIT 1`)
        .get(raw);
      if (direct) {
        corrections.push(raw);
        continue;
      }
      const local = new Map<string, number>();
      const grams = trigrams(raw);
      const seen = new Set<string>();
      for (const g of grams) {
        const rows = this.db
          .prepare(`SELECT term FROM ${this.tTermsFts} WHERE ${this.tTermsFts} MATCH ?`)
          .all(g) as Array<{ term: string }>;
        for (const r of rows) {
          if (seen.has(r.term)) continue;
          seen.add(r.term);
          local.set(r.term, (local.get(r.term) ?? 0) + 1);
        }
      }
      const ranked = rankCandidates(raw, local);
      if (ranked.length > 0 && ranked[0].distance > 0) {
        corrections.push(ranked[0].term);
        changed = true;
      } else {
        corrections.push(raw);
      }
    }
    return changed ? corrections.join(' ') : null;
  }

  count(): number {
    const r = this.stmtCount.get() as { c: number };
    return r.c;
  }

  close(): void {
    // db lifecycle is managed by the pool; intentional no-op
  }

  // Test/debug helpers
  _preprocessForIndex(text: string): string {
    return preprocessForIndex(text, this.tokenOpts);
  }
}
