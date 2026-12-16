import { createHash } from 'node:crypto';
import { recordAudit } from '../../shared/audit.js';
import type { Embedder } from '../embeddings/types.js';
import type { DocumentInterface } from '../types.js';
import type { VectorRecord, VectorStore } from '../vectorstore/types.js';
import type { RecordManager } from './record-manager.js';
import type { CleanupMode, IndexOptions, IndexResult } from './types.js';

export interface IndexArgs<M extends Record<string, unknown> = Record<string, unknown>> {
  docs: DocumentInterface<M>[];
  vectorStore: VectorStore<M>;
  embedder: Embedder;
  recordManager: RecordManager;
  options?: IndexOptions;
}

/**
 * Idempotent ingest: writes new/changed docs to the vector store, skips
 * unchanged ones, and (depending on `cleanup`) removes stale docs.
 *
 * Cleanup modes (mirroring langchainjs):
 *   - `none`        : never delete; pure upsert. Useful when sources are
 *                     additive (event streams).
 *   - `incremental` : after upserting this batch, delete any records that
 *                     share `groupId` with the batch but were not refreshed
 *                     by it (i.e. removed from source).
 *   - `full`        : same as `incremental` but with no group filter —
 *                     anything not refreshed is removed.
 *
 * `sourceId` is read from `metadata[sourceIdKey]` (default 'source'). If a
 * doc has no source id, the function uses the doc's `id` or a hash of its
 * content.
 *
 * Content hash uses sha256 over `pageContent + JSON(metadata-without-source-id)`
 * so changes to either trigger re-embed.
 */
export async function index<M extends Record<string, unknown> = Record<string, unknown>>(
  args: IndexArgs<M>,
): Promise<IndexResult> {
  const { docs, vectorStore, embedder, recordManager } = args;
  const cleanup: CleanupMode = args.options?.cleanup ?? 'none';
  const groupId = args.options?.groupId;
  const sourceIdKey = args.options?.sourceIdKey ?? 'source';
  const recordKeyOf = args.options?.recordKeyOf;

  if (vectorStore.dimensions !== embedder.dimensions) {
    throw new Error(
      `index(): vectorStore dim ${vectorStore.dimensions} != embedder dim ${embedder.dimensions}`,
    );
  }

  const now = Date.now();
  const toEmbedIdx: number[] = [];
  const toEmbedTexts: string[] = [];
  const planned: Array<{
    sourceId: string;
    vectorId: string;
    contentHash: string;
    doc: DocumentInterface<M>;
    isNew: boolean;
    refresh: boolean;
  }> = [];

  let numSkipped = 0;
  let numAdded = 0;
  let numUpdated = 0;

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    const explicitId = (doc.metadata as Record<string, unknown>)[sourceIdKey];
    const sourceId =
      (typeof explicitId === 'string' ? explicitId : undefined) ??
      doc.id ??
      hashContent(doc.pageContent);
    // `recordKey` is the dedup identity, `sourceId` stays the recall-collapse
    // pointer. They diverge only when the caller splits one source into many
    // chunks (see `IndexOptions.recordKeyOf`); by default they are the same.
    const recordKey = recordKeyOf?.(doc) ?? sourceId;
    const contentHash = hashContent(`${doc.pageContent}|${stableMeta(doc.metadata, sourceIdKey)}`);
    const vectorId = `${recordKey}#${contentHash.slice(0, 12)}`;

    const existing = await recordManager.get(recordKey);
    if (existing && existing.contentHash === contentHash) {
      planned.push({
        sourceId: recordKey,
        vectorId: existing.vectorId,
        contentHash,
        doc,
        isNew: false,
        refresh: true,
      });
      numSkipped++;
      continue;
    }
    if (existing) numUpdated++;
    else numAdded++;
    planned.push({
      sourceId: recordKey,
      vectorId,
      contentHash,
      doc,
      isNew: !existing,
      refresh: true,
    });
    toEmbedIdx.push(i);
    // Embed the splitter-supplied `embedContent` (heading-path prefix) when
    // present; the stored `content` below stays the clean `pageContent`.
    toEmbedTexts.push(doc.embedContent ?? doc.pageContent);
  }

  // Embed only docs whose content changed.
  let vectors: Float32Array[] = [];
  if (toEmbedTexts.length > 0) {
    vectors = await embedder.embedDocuments(toEmbedTexts);
  }

  // Replace stale vector rows: remove old vectorIds whose sourceId is being updated.
  const toRemoveBeforeAdd: string[] = [];
  for (const p of planned) {
    if (!p.isNew && toEmbedIdx.includes(docs.indexOf(p.doc))) {
      const prev = await recordManager.get(p.sourceId);
      if (prev && prev.vectorId !== p.vectorId) toRemoveBeforeAdd.push(prev.vectorId);
    }
  }
  if (toRemoveBeforeAdd.length > 0) await vectorStore.delete(toRemoveBeforeAdd);

  // Add new vectors.
  if (toEmbedTexts.length > 0) {
    const additions: VectorRecord<M>[] = toEmbedIdx.map((idx, j) => {
      const planEntry = planned.find((p) => p.doc === docs[idx])!;
      return {
        id: planEntry.vectorId,
        vector: vectors[j],
        content: docs[idx].pageContent,
        metadata: docs[idx].metadata,
        createdAt: now,
      };
    });
    await vectorStore.addVectors(additions);
  }

  // Update record manager.
  await recordManager.upsertMany(
    planned.map((p) => ({
      sourceId: p.sourceId,
      vectorId: p.vectorId,
      contentHash: p.contentHash,
      groupId,
      updatedAt: now,
    })),
  );

  // Cleanup stale source records. Scope by groupId only and diff against this
  // batch's sourceIds — an `updatedBefore: now` filter would miss records the
  // previous batch wrote inside the same millisecond (Date.now() granularity).
  let numDeleted = 0;
  if (cleanup === 'incremental' || cleanup === 'full') {
    const scope: { groupId?: string } = {};
    if (cleanup === 'incremental') scope.groupId = groupId;
    const refreshed = new Set(planned.map((p) => p.sourceId));
    const stale = (await recordManager.listKeys(scope)).filter((id) => !refreshed.has(id));
    if (stale.length > 0) {
      const staleRecords = await Promise.all(stale.map((id) => recordManager.get(id)));
      const vectorIds = staleRecords
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .map((r) => r.vectorId);
      await vectorStore.delete(vectorIds);
      await recordManager.delete(stale);
      numDeleted = stale.length;
    }
  }

  recordAudit('rag_index', `cleanup=${cleanup}`, 'system', {
    added: numAdded,
    updated: numUpdated,
    skipped: numSkipped,
    deleted: numDeleted,
  });

  return { numAdded, numUpdated, numSkipped, numDeleted };
}

function hashContent(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function stableMeta(meta: Record<string, unknown>, excludeKey: string): string {
  const keys = Object.keys(meta)
    .filter((k) => k !== excludeKey)
    .sort();
  return keys.map((k) => `${k}=${stringify(meta[k])}`).join('|');
}

function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
}
