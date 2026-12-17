import {
  Document,
  type DocStore,
  type DocumentInterface,
  type Embedder,
  type TextSplitter,
  type VectorStore,
  TieredMarkdownSplitter,
  addToMultiVector,
  sha256Fingerprint,
} from '@so-memory/mem';

/**
 * Retrieval-side enhancement orchestration (§4.3, step 8). Two opt-in levers
 * around the kernel's untouched `Memory.recall`:
 *
 *   - MultiVector ingest: long doc → chunks (+ optional LLM summaries /
 *     hypothetical questions) as sub-vectors pointing back at one parent, so a
 *     match on any view collapses to the full parent on recall.
 *   - HyDE: opt-in per-recall (`recall(q, { hyde: true })`) — the callback lives
 *     on the kernel `Memory` (factory forwards `hydeGenerator`); no new wiring
 *     needed here beyond the decision table below.
 */

/**
 * LLM boundary that turns a parent document into extra retrieval views. Both
 * arrays are optional — a generator may emit only summaries, only questions, or
 * both. Absent generator → pure-chunk ingest (behavior unchanged, no LLM cost).
 */
/**
 * Id prefix for a MultiVector parent document (`sha256Fingerprint(content,
 * 'par_')`). Exposed so cold-start assembly can cheaply pre-filter forget-ledger
 * rows to knowledge-document parents (zero IO) before confirming the track.
 */
export const MULTIVECTOR_PARENT_PREFIX = 'par_' as const;

export type SubDocGenerator = (
  parentContent: string,
) => Promise<{ summaries?: string[]; questions?: string[] }>;

export interface MultiVectorDeps<M extends Record<string, unknown> = Record<string, unknown>> {
  vectorStore: VectorStore<M>;
  docStore: DocStore<M>;
  embedder: Embedder;
}

export interface IngestMultiVectorInput<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  content: string;
  /** Metadata copied onto the parent and every sub-doc. */
  metadata: M;
  /** Splitter for the parent → chunks step. Default `TieredMarkdownSplitter`. */
  splitter?: TextSplitter;
  /** Optional LLM step producing summary / hypothetical-question sub-vectors. */
  generator?: SubDocGenerator;
  /**
   * Metadata key each sub-doc uses to point back at the parent. Defaults to
   * `'source'` — the kernel `Memory`'s `sourceIdKey` — so the default recall
   * chain's parent-collapse (`expandHits`) reconstructs the parent for free,
   * without a bespoke `MultiVectorRetriever` in the read path.
   */
  parentIdKey?: string;
  /** Redactor applied to every stored string (parent + all sub-docs). */
  redact?: (text: string) => string;
}

export interface IngestMultiVectorResult {
  parentId: string;
  subIds: string[];
  /** Number of sub-vectors written (chunks + summaries + questions). */
  subDocCount: number;
}

/**
 * MultiVector ingest orchestration. Pure agent-side composition over the
 * kernel's `addToMultiVector` — no new algorithm. Writes the full parent to the
 * doc store and each view (chunk / summary / question) as a sub-vector tagged
 * back to the parent.
 */
export async function ingestMultiVector<
  M extends Record<string, unknown> = Record<string, unknown>,
>(deps: MultiVectorDeps<M>, input: IngestMultiVectorInput<M>): Promise<IngestMultiVectorResult> {
  const redact = input.redact ?? ((t: string) => t);
  const content = redact(input.content);
  if (!content.trim()) throw new Error('ingestMultiVector: content is empty');

  // Heading breadcrumb goes into the embedded text only: a chunk whose body never
  // names the document's topic (a bare component table) still matches it.
  const splitter = input.splitter ?? new TieredMarkdownSplitter({ prefixHeadingPath: true });
  const views: Array<{
    text: string;
    embedText?: string;
    headingPath?: string[];
    kind: 'chunk' | 'summary' | 'question';
  }> = (await splitter.splitDocuments([new Document({ pageContent: content, metadata: {} })]))
    .filter((c) => c.pageContent.trim())
    .map((c) => ({
      text: c.pageContent,
      ...(c.embedContent !== undefined ? { embedText: c.embedContent } : {}),
      ...(c.metadata.headingPath ? { headingPath: c.metadata.headingPath } : {}),
      kind: 'chunk' as const,
    }));

  if (input.generator) {
    const { summaries = [], questions = [] } = await input.generator(content);
    for (const s of summaries) {
      const r = redact(s);
      if (r.trim()) views.push({ text: r, kind: 'summary' });
    }
    for (const qn of questions) {
      const r = redact(qn);
      if (r.trim()) views.push({ text: r, kind: 'question' });
    }
  }

  const parentId = sha256Fingerprint(content, MULTIVECTOR_PARENT_PREFIX);
  const parent: DocumentInterface<M> = {
    id: parentId,
    pageContent: content,
    metadata: input.metadata,
  };
  const subDocs: DocumentInterface<M>[] = views.map((v, i) => ({
    id: sha256Fingerprint(`${parentId}:${i}:${v.text}`, 'sub_'),
    pageContent: v.text,
    ...(v.embedText !== undefined ? { embedContent: v.embedText } : {}),
    metadata: {
      ...input.metadata,
      subKind: v.kind,
      ...(v.headingPath ? { headingPath: v.headingPath } : {}),
    } as M,
  }));

  const { subIds } = await addToMultiVector<M>({
    parent,
    subDocs,
    vectorStore: deps.vectorStore,
    docStore: deps.docStore,
    embedder: deps.embedder,
    parentIdKey: input.parentIdKey ?? 'source',
  });
  return { parentId, subIds, subDocCount: subDocs.length };
}

export interface RetrievalStrategy {
  /** Run the zero-cost rule expander (step 5). Always safe to enable. */
  ruleExpand: boolean;
  /** Route through HyDE (pays an LLM call). */
  hyde: boolean;
}

const QUESTION_RE = /\?|^\s*(who|what|when|where|why|how|which|can|does|do|is|are|should|would)\b/i;

/**
 * Decision table (§4.3): pick which query-expansion levers to apply.
 *
 *   | query shape                    | ruleExpand | hyde |
 *   |--------------------------------|------------|------|
 *   | short factual keywords         | yes        | no   | zero cost
 *   | question / long natural lang.  | yes        | yes  | rule + HyDE stack
 *
 * The rule expander is free so it's always on; HyDE (LLM) turns on only when the
 * query looks like a question or is long enough that literal word-overlap likely
 * fails — exactly where a hypothetical answer's embedding helps. The two stack.
 */
export function chooseRetrievalStrategy(query: string): RetrievalStrategy {
  const words = query.trim().split(/\s+/).filter(Boolean);
  const looksNaturalLanguage = QUESTION_RE.test(query) || words.length >= 8;
  return { ruleExpand: true, hyde: looksNaturalLanguage };
}
