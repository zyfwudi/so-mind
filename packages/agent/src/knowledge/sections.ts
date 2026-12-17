import { Document, TieredMarkdownSplitter } from '@so-memory/mem';

/** Id prefix of a vectorless knowledge section (`kdoc_<document hash>:<index>`). */
export const SECTION_ID_PREFIX = 'kdoc_' as const;
/** Section bookkeeping keys. Deliberately not `chunkIndex` / `parentId`: version reconcile skips those as sub-vectors. */
export const SECTION_INDEX_METADATA_KEY = 'sectionIndex' as const;
export const SECTION_COUNT_METADATA_KEY = 'sectionCount' as const;
export const HEADING_PATH_METADATA_KEY = 'headingPath' as const;

export interface SectionRef {
  /** Shared by every section of one imported document: `kdoc_<hash>`. */
  docId: string;
  index: number;
  count: number;
}

/** Playground uploads store one memory per chunk under their own keys (see `playground.ts`). */
const PG_DOC_ID = 'pgDocId' as const;
const PG_DOC_NAME = 'pgDocName' as const;
const PG_CHUNK_INDEX = 'pgChunkIndex' as const;
const PG_CHUNK_COUNT = 'pgChunkCount' as const;
const PG_HEADING_PATH = 'pgHeadingPath' as const;

/**
 * Where a memory sits inside a document stored as several memories, from either
 * writer (`ingestKnowledge` sections or a Playground upload); undefined for
 * anything else, including single-chunk documents.
 */
export function sectionRef(id: string, meta: Record<string, unknown>): SectionRef | undefined {
  const pgDoc = meta[PG_DOC_ID];
  const pgIndex = meta[PG_CHUNK_INDEX];
  const pgCount = meta[PG_CHUNK_COUNT];
  if (typeof pgDoc === 'string' && typeof pgIndex === 'number' && typeof pgCount === 'number') {
    return pgCount < 2 ? undefined : { docId: pgDoc, index: pgIndex, count: pgCount };
  }
  const index = meta[SECTION_INDEX_METADATA_KEY];
  const count = meta[SECTION_COUNT_METADATA_KEY];
  if (typeof index !== 'number' || typeof count !== 'number' || count < 2) return undefined;
  const cut = id.lastIndexOf(':');
  if (!id.startsWith(SECTION_ID_PREFIX) || cut < 0) return undefined;
  return { docId: id.slice(0, cut), index, count };
}

/** Heading breadcrumb of a section, under whichever key its writer used. */
export function sectionHeadingPath(meta: Record<string, unknown>): string[] {
  const raw = meta[HEADING_PATH_METADATA_KEY] ?? meta[PG_HEADING_PATH];
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string') : [];
}

/** `upload:a.md` → `a.md`; a path keeps its last segment. Undefined when there is no source. */
export function fileNameOf(uri: unknown): string | undefined {
  if (typeof uri !== 'string' || !uri) return undefined;
  return (
    uri
      .replace(/^upload:/, '')
      .split('/')
      .pop() || undefined
  );
}

/** The file name a Playground upload was given, when there is one. */
export function sectionDocName(meta: Record<string, unknown>): string | undefined {
  const v = meta[PG_DOC_NAME];
  return typeof v === 'string' && v ? v : undefined;
}

export const sectionId = (docId: string, index: number): string => `${docId}:${index}`;

/** Section text without the heading breadcrumb that was stored in front of it for indexing. */
export function sectionBody(content: string, headingPath: unknown): string {
  if (!Array.isArray(headingPath) || headingPath.length === 0) return content;
  const prefix = `${headingPath.join(' > ')}\n`;
  return content.startsWith(prefix) ? content.slice(prefix.length) : content;
}

/** One navigable piece of an assembled document. */
export interface DocChunk {
  index: number;
  /** Memory id of the section; absent for chunks re-derived from a whole stored document. */
  id?: string;
  headingPath: string[];
  /** Body without the indexing-only heading breadcrumb. */
  text: string;
}

/**
 * Chunks of a document stored whole (the `par_` lane keeps sub-vectors only in the
 * vector index), re-derived with the ingest splitter. Overlapping tier-3 chunks are
 * trimmed by line range so that joining the chunks reproduces the document once.
 */
export async function splitForView(content: string): Promise<DocChunk[]> {
  const splitter = new TieredMarkdownSplitter({ prefixHeadingPath: false });
  const parts = await splitter.splitDocuments([
    new Document({ pageContent: content, metadata: {} }),
  ]);
  const lines = content.split('\n');
  const out: DocChunk[] = [];
  let shown = 0;
  for (const part of parts) {
    const range = (part.metadata as { loc?: { lines?: { from: number; to: number } } }).loc?.lines;
    const path = (part.metadata as { headingPath?: string[] }).headingPath ?? [];
    const from = Math.max(range?.from ?? shown + 1, shown + 1);
    const to = range?.to ?? lines.length;
    if (from > to) continue;
    const text = lines.slice(from - 1, to).join('\n');
    shown = to;
    if (text.trim()) out.push({ index: out.length, headingPath: path, text });
  }
  return out;
}
