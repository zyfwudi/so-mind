import { SqliteStore } from '../../shared/sqlite-store.js';
import type { DocumentInterface } from '../types.js';

/**
 * K/V storage for full "parent" documents whose derived views (chunks,
 * summaries, hypothetical-questions) live in the VectorStore. Kept minimal
 * so callers can plug in sqlite / redis / their own backing table without
 * pulling extra deps into rag.
 */
export interface DocStore<M extends Record<string, unknown> = Record<string, unknown>> {
  get(id: string): Promise<DocumentInterface<M> | undefined>;
  mget(ids: string[]): Promise<Array<DocumentInterface<M> | undefined>>;
  set(id: string, doc: DocumentInterface<M>): Promise<void>;
  mset(entries: Array<[string, DocumentInterface<M>]>): Promise<void>;
  delete(ids: string[]): Promise<void>;
  /**
   * Total stored document count — the corpus size N used as the IDF base when
   * a retriever needs to discount high-document-frequency signals (see the
   * graph_fts entity IDF decay in `Memory.buildRouter`). Optional so custom
   * backends need not implement it; callers must degrade gracefully when absent.
   */
  count?(): Promise<number>;
  /**
   * Enumerate every stored parent document. Optional so custom backends need
   * not implement it; the embedding hot-migration (`reindexVectorStore`) needs
   * it to replay original text through a new embedder, since chunks in the
   * vector store are lossy derivations. Callers must degrade when absent.
   */
  listAll?(): AsyncIterable<[string, DocumentInterface<M>]>;
  /**
   * Enumerate stored documents whose `metadata.sessionId` equals `sessionId`.
   * Optional index-backed narrowing of `listAll()`: the agent's distill path
   * (`collectLayer`) needs every L0 of one session, and scanning the whole
   * corpus to skip other sessions is O(N) in the corpus, not O(matches) — this
   * lets a backend predicate-push. Callers must degrade to `listAll()` (then
   * `recall`) when absent.
   */
  listBySession?(sessionId: string): Promise<Array<DocumentInterface<M>>>;
  /**
   * Documents whose `metadata.sourceIds` contains any of `sourceIds` — the
   * reverse lookup behind source-invalidation (which derived memories rest on a
   * deleted source). Optional like `listBySession`; callers degrade to a
   * `listAll()` scan when absent.
   */
  listReferencing?(sourceIds: string[]): Promise<Array<DocumentInterface<M>>>;
}

export class InMemoryDocStore<M extends Record<string, unknown> = Record<string, unknown>>
  implements DocStore<M>
{
  private readonly store = new Map<string, DocumentInterface<M>>();

  async get(id: string): Promise<DocumentInterface<M> | undefined> {
    return this.store.get(id);
  }

  async mget(ids: string[]): Promise<Array<DocumentInterface<M> | undefined>> {
    return ids.map((id) => this.store.get(id));
  }

  async set(id: string, doc: DocumentInterface<M>): Promise<void> {
    this.store.set(id, doc);
  }

  async mset(entries: Array<[string, DocumentInterface<M>]>): Promise<void> {
    for (const [id, doc] of entries) this.store.set(id, doc);
  }

  async delete(ids: string[]): Promise<void> {
    for (const id of ids) this.store.delete(id);
  }

  async count(): Promise<number> {
    return this.store.size;
  }

  async *listAll(): AsyncIterable<[string, DocumentInterface<M>]> {
    for (const entry of this.store.entries()) yield entry;
  }

  async listBySession(sessionId: string): Promise<Array<DocumentInterface<M>>> {
    const out: DocumentInterface<M>[] = [];
    for (const doc of this.store.values()) {
      if ((doc.metadata as Record<string, unknown>).sessionId === sessionId) out.push(doc);
    }
    return out;
  }

  async listReferencing(sourceIds: string[]): Promise<Array<DocumentInterface<M>>> {
    const wanted = new Set(sourceIds);
    const out: DocumentInterface<M>[] = [];
    for (const doc of this.store.values()) {
      const ids = (doc.metadata as Record<string, unknown>).sourceIds;
      if (Array.isArray(ids) && ids.some((s) => typeof s === 'string' && wanted.has(s))) out.push(doc);
    }
    return out;
  }
}

/**
 * Envelope stored in the underlying `SqliteStore`. `DocumentInterface.id` is
 * optional, but the store keys on the caller-supplied `id`, so we carry it on
 * the envelope (which satisfies `Deletable`) rather than trusting `doc.id`.
 */
interface DocRow<M extends Record<string, unknown>> {
  id: string;
  doc: DocumentInterface<M>;
}

export interface SqliteDocStoreOptions {
  /** Path to the shared cold `memory.db`. */
  dbPath: string;
  /** Collection suffix → `docs_{collection}` table. Defaults to `main`. */
  collection?: string;
}

/**
 * Persistent `DocStore` backed by the shared `memory.db`. Parent documents
 * survive restarts so drill-down can recover evidence. Shares the pooled
 * connection with the other cold stores (isolated by the `docs_{collection}`
 * table prefix), matching `SqliteMemoryStatsStore` / `SqliteVectorStore`.
 */
export class SqliteDocStore<M extends Record<string, unknown> = Record<string, unknown>>
  implements DocStore<M>
{
  private readonly store: SqliteStore<DocRow<M>>;

  constructor(opts: SqliteDocStoreOptions) {
    const collection = opts.collection ?? 'main';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection)) {
      throw new Error(`SqliteDocStore: invalid collection '${collection}'`);
    }
    this.store = new SqliteStore<DocRow<M>>(opts.dbPath, `docs_${collection}`);
    // Index metadata.sessionId so listBySession is O(matches), not O(corpus).
    // The row envelope is { id, doc }, so the path is $.doc.metadata.sessionId.
    this.store.ensureGeneratedIndex('session_id', '$.doc.metadata.sessionId');
  }

  async get(id: string): Promise<DocumentInterface<M> | undefined> {
    const row = await this.store.get(id);
    return row?.doc;
  }

  async mget(ids: string[]): Promise<Array<DocumentInterface<M> | undefined>> {
    if (ids.length === 0) return [];
    // Fetch present rows then reorder by input, filling misses with undefined —
    // preserves the positional contract Memory.expandHits relies on.
    const found = new Map<string, DocumentInterface<M>>();
    for (const id of ids) {
      const row = await this.store.get(id);
      if (row) found.set(id, row.doc);
    }
    return ids.map((id) => found.get(id));
  }

  async set(id: string, doc: DocumentInterface<M>): Promise<void> {
    await this.store.set(id, { id, doc });
  }

  async mset(entries: Array<[string, DocumentInterface<M>]>): Promise<void> {
    await this.store.setMany(entries.map(([id, doc]) => [id, { id, doc }]));
  }

  async delete(ids: string[]): Promise<void> {
    await this.store.deleteMany(ids);
  }

  async count(): Promise<number> {
    return this.store.count();
  }

  async *listAll(): AsyncIterable<[string, DocumentInterface<M>]> {
    // `SqliteStore.list()` returns every row envelope ({ id, doc }); yield them
    // one at a time so reindex can stream without buffering the whole corpus.
    const rows = await this.store.list();
    for (const row of rows) yield [row.id, row.doc];
  }

  async listBySession(sessionId: string): Promise<Array<DocumentInterface<M>>> {
    // Index-backed (see ensureGeneratedIndex in the constructor): scans only
    // matching rows, not the whole corpus.
    const rows = await this.store.listByColumn('session_id', sessionId);
    return rows.map((r) => r.doc);
  }

  async listReferencing(sourceIds: string[]): Promise<Array<DocumentInterface<M>>> {
    if (sourceIds.length === 0) return [];
    // json_each runs inside SQLite; envelope is { id, doc }, so the array lives
    // at $.doc.metadata.sourceIds.
    const rows = await this.store.listByJsonArrayContains('$.doc.metadata.sourceIds', sourceIds);
    return rows.map((r) => r.doc);
  }

  /** Release the shared pooled connection. Idempotent (see driver pool). */
  close(): void {
    this.store.close();
  }
}
