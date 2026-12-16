import { sha256Fingerprint } from '../../shared/fingerprint.js';
import type { Embedder } from '../embeddings/types.js';
import type { DocumentInterface, QueryInput } from '../types.js';
import type { VectorStore } from '../vectorstore/types.js';
import type { DocStore } from './docstore.js';
import type { RetrievedDocument, Retriever } from './types.js';

export const DEFAULT_PARENT_ID_KEY = 'parentId';

export interface MultiVectorRetrieverOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  /**
   * Inner retriever over the *sub-documents* (chunks / summaries /
   * hypothetical questions). Typically a `VectorRetriever` bound to the
   * same vector store where sub-doc vectors live.
   */
  retriever: Retriever<M>;
  /** Store holding the full parent documents keyed by parent id. */
  docStore: DocStore<M>;
  /** Metadata key on sub-docs that points back to the parent id. */
  parentIdKey?: string;
  /** Candidates to fetch from the inner retriever before parent dedup. */
  fetchK?: number;
  /** Final parents to return. */
  k?: number;
  /**
   * When true (default), sub-doc hits without a parentId pass through
   * untouched. When false, they are dropped — useful if the corpus is
   * guaranteed to be indexed via MultiVector.
   */
  passthroughOrphans?: boolean;
  name?: string;
}

/**
 * Retrieves *parent* documents by matching against multiple views of them
 * (raw chunks, LLM summaries, hypothetical questions, ...). Sub-doc hits
 * are deduplicated by `metadata[parentIdKey]`, keeping the best score.
 *
 * This is a generalization of ParentDocument retrieval — anything you can
 * embed and tag with a `parentId` works: a paragraph, a summary, a
 * question. The parent's full text is loaded from `DocStore` before
 * returning.
 */
export class MultiVectorRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly retriever: Retriever<M>;
  private readonly docStore: DocStore<M>;
  private readonly parentIdKey: string;
  private readonly fetchK: number;
  private readonly defaultK: number;
  private readonly passthroughOrphans: boolean;

  constructor(opts: MultiVectorRetrieverOptions<M>) {
    this.retriever = opts.retriever;
    this.docStore = opts.docStore;
    this.parentIdKey = opts.parentIdKey ?? DEFAULT_PARENT_ID_KEY;
    this.fetchK = opts.fetchK ?? 20;
    this.defaultK = opts.k ?? 4;
    this.passthroughOrphans = opts.passthroughOrphans ?? true;
    this.name = opts.name ?? 'multi-vector';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const limit = k ?? this.defaultK;
    const hits = await this.retriever.getRelevantDocuments(input, this.fetchK);

    const bestByParent = new Map<string, { parentId: string; score: number; orphan: boolean; hit: RetrievedDocument<M> }>();
    for (const hit of hits) {
      const parentId = readParentId(hit.doc, this.parentIdKey);
      if (parentId === undefined) {
        if (!this.passthroughOrphans) continue;
        const key = `__orphan__:${hit.doc.id ?? hit.doc.pageContent}`;
        const prev = bestByParent.get(key);
        if (!prev || hit.score > prev.score) {
          bestByParent.set(key, { parentId: key, score: hit.score, orphan: true, hit });
        }
        continue;
      }
      const prev = bestByParent.get(parentId);
      if (!prev || hit.score > prev.score) {
        bestByParent.set(parentId, { parentId, score: hit.score, orphan: false, hit });
      }
    }

    const ranked = Array.from(bestByParent.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const parentIdsToFetch = ranked.filter((r) => !r.orphan).map((r) => r.parentId);
    const parents = await this.docStore.mget(parentIdsToFetch);
    const parentMap = new Map<string, DocumentInterface<M> | undefined>();
    parentIdsToFetch.forEach((id, i) => {
      parentMap.set(id, parents[i]);
    });

    const out: RetrievedDocument<M>[] = [];
    for (const r of ranked) {
      if (r.orphan) {
        out.push({ doc: r.hit.doc, score: r.score, source: `${this.name}:orphan` });
        continue;
      }
      const parent = parentMap.get(r.parentId);
      if (!parent) {
        // Parent missing — fall back to the sub-doc so the caller still
        // sees something rather than a silent drop.
        out.push({
          doc: r.hit.doc,
          score: r.score,
          source: `${this.name}:missing-parent`,
        });
        continue;
      }
      out.push({ doc: parent, score: r.score, source: this.name });
    }
    return out;
  }
}

function readParentId(doc: DocumentInterface, key: string): string | undefined {
  const v = (doc.metadata as Record<string, unknown>)[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export interface AddMultiVectorArgs<M extends Record<string, unknown> = Record<string, unknown>> {
  parent: DocumentInterface<M>;
  /**
   * One or more sub-documents (chunks / summaries / hypothetical
   * questions) that will be embedded and linked back to the parent.
   * Their metadata is augmented with `[parentIdKey]: parent.id`.
   */
  subDocs: DocumentInterface<M>[];
  vectorStore: VectorStore<M>;
  docStore: DocStore<M>;
  embedder: Embedder;
  parentIdKey?: string;
}

/**
 * Convenience ingest helper: writes the parent to `docStore`, tags each
 * sub-doc with `parentId`, and adds sub-docs to the `vectorStore`.
 * Returns the resolved parent id and the vector ids of the sub-docs.
 */
export async function addToMultiVector<M extends Record<string, unknown> = Record<string, unknown>>(
  args: AddMultiVectorArgs<M>,
): Promise<{ parentId: string; subIds: string[] }> {
  const parentId = args.parent.id ?? sha256Fingerprint(args.parent.pageContent, 'par_');
  const key = args.parentIdKey ?? DEFAULT_PARENT_ID_KEY;
  await args.docStore.set(parentId, { ...args.parent, id: parentId });
  const tagged = args.subDocs.map((d) => ({
    ...d,
    metadata: { ...d.metadata, [key]: parentId } as M,
  }));
  const subIds = await args.vectorStore.addDocuments(tagged, args.embedder);
  return { parentId, subIds };
}
