import type { DocumentInterface } from '../types.js';

export type CleanupMode = 'none' | 'incremental' | 'full';

export interface SourceRecord {
  /** Stable identifier for the source document (e.g. file path, URL, DB id). */
  sourceId: string;
  /** Identifier of the chunk inside the vector store. */
  vectorId: string;
  /** sha256 of normalized content for idempotent reuse. */
  contentHash: string;
  /** Optional group for full-cleanup scoping. */
  groupId?: string;
  /** When this record was last written. */
  updatedAt: number;
}

export interface IndexOptions {
  /** Strategy for deleting stale records from earlier indexing runs. */
  cleanup?: CleanupMode;
  /**
   * For `incremental` and `full`, restrict cleanup scope to records sharing
   * this groupId. Lets you keep many sources in the same record manager
   * without cross-deleting.
   */
  groupId?: string;
  /** Identifier of the sourceIdKey property on each Document's metadata. */
  sourceIdKey?: string;
  /**
   * Resolve the record-manager key for a document, overriding the default
   * (`metadata[sourceIdKey]` → doc id → content hash).
   *
   * Why this exists: one *source* can legitimately map to several *records*. A
   * split document writes N chunks that all carry the same parent `source`
   * (that pointer is what recall collapses on), but the record manager keys by
   * source — so without this hook all N chunks collide into one row, the extra
   * vectors are never tracked, and a re-ingest deletes them. Returning a
   * per-chunk key keeps idempotency at chunk granularity while the parent
   * pointer stays intact. Return `undefined` to fall back to the default.
   */
  recordKeyOf?: (doc: DocumentInterface<Record<string, unknown>>) => string | undefined;
}

export interface IndexResult {
  numAdded: number;
  numUpdated: number;
  numSkipped: number;
  numDeleted: number;
}
