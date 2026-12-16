import { sha256Fingerprint } from '../../shared/fingerprint.js';
import { Document } from '../documents/document.js';
import type { TextSplitter } from '../documents/splitter.js';
import type { Embedder } from '../embeddings/types.js';
import type { DocumentInterface, QueryInput } from '../types.js';
import type { VectorStore } from '../vectorstore/types.js';
import type { DocStore } from './docstore.js';
import {
  DEFAULT_PARENT_ID_KEY,
  MultiVectorRetriever,
  type MultiVectorRetrieverOptions,
} from './multi-vector.js';
import type { RetrievedDocument, Retriever } from './types.js';
import { VectorRetriever } from './vector.js';

export interface ParentDocumentRetrieverOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends Omit<MultiVectorRetrieverOptions<M>, 'retriever'> {
  /**
   * Retriever over the *child chunks*. If omitted, a `VectorRetriever` is
   * built from the provided `childVectorStore` + `embedder`.
   */
  retriever?: Retriever<M>;
  childVectorStore?: VectorStore<M>;
  embedder?: Embedder;
}

/**
 * Index small chunks, return the enclosing parent document. The classic
 * "small-to-big" RAG pattern: chunks give precise semantic hits, parents
 * give the LLM enough context.
 *
 * Under the hood this is `MultiVectorRetriever` with a single view
 * (chunks). The two are separated so users hitting the common case get a
 * shorter constructor + a matching `addParent()` helper that runs the
 * splitter for them.
 */
export class ParentDocumentRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly inner: MultiVectorRetriever<M>;

  constructor(opts: ParentDocumentRetrieverOptions<M>) {
    const retriever =
      opts.retriever ??
      (() => {
        if (!opts.childVectorStore || !opts.embedder) {
          throw new Error(
            'ParentDocumentRetriever: provide either `retriever` or (`childVectorStore` + `embedder`)',
          );
        }
        return new VectorRetriever<M>({
          vectorStore: opts.childVectorStore,
          embedder: opts.embedder,
          k: opts.fetchK ?? 20,
          name: 'parent-doc:children',
        });
      })();

    this.inner = new MultiVectorRetriever<M>({
      retriever,
      docStore: opts.docStore,
      parentIdKey: opts.parentIdKey ?? DEFAULT_PARENT_ID_KEY,
      fetchK: opts.fetchK,
      k: opts.k,
      passthroughOrphans: opts.passthroughOrphans,
      name: opts.name ?? 'parent-document',
    });
    this.name = this.inner.name;
  }

  getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    return this.inner.getRelevantDocuments(input, k);
  }
}

export interface AddParentArgs<M extends Record<string, unknown> = Record<string, unknown>> {
  parent: DocumentInterface<M>;
  childSplitter: TextSplitter;
  /**
   * Optional coarser splitter that carves the source into *intermediate*
   * parents before the child splitter runs. When present, each
   * intermediate slice becomes its own parent doc and children are only
   * split from that slice — useful when the whole document is too large
   * to send to an LLM.
   */
  parentSplitter?: TextSplitter;
  vectorStore: VectorStore<M>;
  docStore: DocStore<M>;
  embedder: Embedder;
  parentIdKey?: string;
}

/**
 * Split → store parent(s) → embed children. Returns the parent ids that
 * were written.
 */
export async function addParentDocuments<
  M extends Record<string, unknown> = Record<string, unknown>,
>(args: AddParentArgs<M>): Promise<string[]> {
  const key = args.parentIdKey ?? DEFAULT_PARENT_ID_KEY;
  const parents: DocumentInterface<M>[] = args.parentSplitter
    ? await args.parentSplitter.splitDocuments([args.parent])
    : [args.parent];

  const parentIds: string[] = [];
  const allChildren: DocumentInterface<M>[] = [];
  for (const p of parents) {
    const parentId = p.id ?? sha256Fingerprint(p.pageContent, 'par_');
    const stored: DocumentInterface<M> = { ...p, id: parentId };
    await args.docStore.set(parentId, stored);
    parentIds.push(parentId);

    const children = await args.childSplitter.splitDocuments([stored]);
    for (const c of children) {
      allChildren.push(
        new Document<M>({
          pageContent: c.pageContent,
          metadata: { ...c.metadata, [key]: parentId } as M,
        }),
      );
    }
  }
  if (allChildren.length > 0) {
    await args.vectorStore.addDocuments(allChildren, args.embedder);
  }
  return parentIds;
}
