import type { DocumentInterface } from '../types.js';
import { Document } from './document.js';
import type { HeadingCrumb } from './heading-path.js';

export type LengthFunction = (text: string) => number;

export interface TextSplitterOptions {
  chunkSize?: number;
  chunkOverlap?: number;
  lengthFunction?: LengthFunction;
  keepSeparator?: boolean;
  /**
   * When true, markdown-aware splitters prepend each chunk's heading path to
   * its `embedContent` (the vectorized text) while leaving `pageContent`
   * clean. No effect on the base splitter, which has no heading awareness.
   */
  prefixHeadingPath?: boolean;
}

/** Source line span (1-indexed, inclusive) a chunk occupies in its parent. */
export interface ChunkLoc {
  lines: { from: number; to: number };
}

/** Metadata every {@link TextSplitter.splitDocuments} chunk carries. */
export type ChunkMetadata = {
  chunkIndex: number;
  chunkOf?: string;
  headingPath?: string[];
  /** Structured heading breadcrumb (ATX level + text per rung) for the chunk. */
  headers?: HeadingCrumb[];
  loc?: ChunkLoc;
};

const DEFAULT_CHUNK_SIZE = 1000;
const DEFAULT_CHUNK_OVERLAP = 200;
const charLength: LengthFunction = (s) => s.length;

export abstract class TextSplitter {
  protected chunkSize: number;
  protected chunkOverlap: number;
  protected lengthFunction: LengthFunction;
  protected keepSeparator: boolean;
  protected prefixHeadingPath: boolean;

  constructor(opts: TextSplitterOptions = {}) {
    this.chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.chunkOverlap = opts.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP;
    this.lengthFunction = opts.lengthFunction ?? charLength;
    this.keepSeparator = opts.keepSeparator ?? false;
    this.prefixHeadingPath = opts.prefixHeadingPath ?? false;
    if (this.chunkOverlap >= this.chunkSize) {
      throw new Error(
        `chunkOverlap (${this.chunkOverlap}) must be < chunkSize (${this.chunkSize})`,
      );
    }
  }

  abstract splitText(text: string): Promise<string[]>;

  /**
   * Markdown-aware subclasses override this to report the heading breadcrumb
   * in effect at `offset` within `text`. The base splitter has no heading
   * awareness, so it always returns `undefined` (no headingPath, no prefix).
   */
  protected headingPathFor(_text: string, _offset: number): string[] | undefined {
    return undefined;
  }

  /**
   * Structured counterpart of {@link headingPathFor}: the heading breadcrumb
   * with ATX levels in effect at `offset`. Base splitter has no heading
   * awareness → `undefined`. Markdown-aware subclasses override it.
   */
  protected headersFor(_text: string, _offset: number): HeadingCrumb[] | undefined {
    return undefined;
  }

  /**
   * Extra per-chunk metadata for the chunk occupying `[start, end)` in `text`.
   * Base splitter contributes nothing; subclasses with their own structural
   * notion (e.g. the conversation splitter's turn range) override it.
   */
  protected extraMetadataFor(
    _text: string,
    _start: number,
    _end: number,
  ): Record<string, unknown> | undefined {
    return undefined;
  }

  async splitDocuments<M extends Record<string, unknown>>(
    docs: DocumentInterface<M>[],
  ): Promise<Document<M & ChunkMetadata>[]> {
    const out: Document<M & ChunkMetadata>[] = [];
    for (const doc of docs) {
      const source = doc.pageContent;
      const parts = await this.splitText(source);
      // Track the running offset so repeated/identical chunks resolve to the
      // right occurrence. Advance the cursor to just PAST the current chunk's
      // start (not its end): chunks are emitted in source order and each starts
      // strictly later, so `offset + 1` both moves forward (disambiguating
      // repeats) and stays before the next chunk's start — which, under
      // chunkOverlap > 0, lies inside this chunk's span. Advancing to the end
      // would skip that overlap region and mis-locate the next chunk.
      let cursor = 0;
      parts.forEach((pageContent, chunkIndex) => {
        const at = source.indexOf(pageContent, cursor);
        const offset = at >= 0 ? at : cursor;
        cursor = offset + 1;

        const from = countLines(source, 0, offset) + 1;
        const to = from + countLines(pageContent, 0, pageContent.length);
        const headingPath = this.headingPathFor(source, offset);
        const headers = this.headersFor(source, offset);
        const extra = this.extraMetadataFor(source, offset, offset + pageContent.length);

        const metadata = {
          ...doc.metadata,
          chunkIndex,
          ...(doc.id !== undefined ? { chunkOf: doc.id } : {}),
          ...(headingPath && headingPath.length > 0 ? { headingPath } : {}),
          ...(headers && headers.length > 0 ? { headers } : {}),
          ...extra,
          loc: { lines: { from, to } },
        } as M & ChunkMetadata;

        const embedContent =
          this.prefixHeadingPath && headingPath && headingPath.length > 0
            ? `${headingPath.join(' > ')}\n${pageContent}`
            : undefined;

        out.push(
          new Document({
            pageContent,
            metadata,
            ...(embedContent !== undefined ? { embedContent } : {}),
          }),
        );
      });
    }
    return out;
  }

  protected joinDocs(docs: string[], separator: string): string | null {
    const text = docs.join(separator).trim();
    return text === '' ? null : text;
  }

  protected mergeSplits(splits: string[], separator: string): string[] {
    const docs: string[] = [];
    const currentDoc: string[] = [];
    let total = 0;
    const sepLen = this.lengthFunction(separator);

    for (const piece of splits) {
      const len = this.lengthFunction(piece);
      if (total + len + (currentDoc.length > 0 ? sepLen : 0) > this.chunkSize) {
        if (currentDoc.length > 0) {
          const joined = this.joinDocs(currentDoc, separator);
          if (joined !== null) docs.push(joined);
          while (
            total > this.chunkOverlap ||
            (total + len + (currentDoc.length > 0 ? sepLen : 0) > this.chunkSize && total > 0)
          ) {
            const removed = currentDoc.shift();
            if (removed === undefined) break;
            total -= this.lengthFunction(removed) + (currentDoc.length > 0 ? sepLen : 0);
          }
        }
      }
      currentDoc.push(piece);
      total += len + (currentDoc.length > 1 ? sepLen : 0);
    }
    const joined = this.joinDocs(currentDoc, separator);
    if (joined !== null) docs.push(joined);
    return docs;
  }
}

const DEFAULT_SEPARATORS = ['\n\n', '\n', ' ', ''];

const LANGUAGE_SEPARATORS: Record<string, string[]> = {
  markdown: ['\n## ', '\n### ', '\n#### ', '\n\n', '\n', ' ', ''],
  html: ['<\\/h1>', '<\\/h2>', '<\\/p>', '<\\/div>', '\n\n', '\n', ' ', ''],
  python: ['\nclass ', '\ndef ', '\n\tdef ', '\n\n', '\n', ' ', ''],
  js: ['\nfunction ', '\nconst ', '\nlet ', '\nclass ', '\nexport ', '\n\n', '\n', ' ', ''],
  ts: [
    '\nfunction ',
    '\nconst ',
    '\nlet ',
    '\nclass ',
    '\nexport ',
    '\ninterface ',
    '\ntype ',
    '\n\n',
    '\n',
    ' ',
    '',
  ],
  go: ['\nfunc ', '\ntype ', '\nvar ', '\nconst ', '\n\n', '\n', ' ', ''],
  java: ['\nclass ', '\npublic ', '\nprivate ', '\nprotected ', '\n\n', '\n', ' ', ''],
};

export interface RecursiveCharacterTextSplitterOptions extends TextSplitterOptions {
  separators?: string[];
}

export class RecursiveCharacterTextSplitter extends TextSplitter {
  protected separators: string[];

  constructor(opts: RecursiveCharacterTextSplitterOptions = {}) {
    super(opts);
    this.separators = opts.separators ?? DEFAULT_SEPARATORS;
  }

  static fromLanguage(
    language: string,
    opts: RecursiveCharacterTextSplitterOptions = {},
  ): RecursiveCharacterTextSplitter {
    const seps = LANGUAGE_SEPARATORS[language];
    if (!seps) throw new Error(`Unsupported language for splitter: ${language}`);
    return new RecursiveCharacterTextSplitter({ ...opts, separators: seps });
  }

  async splitText(text: string): Promise<string[]> {
    return this.recursiveSplit(text, this.separators);
  }

  private recursiveSplit(text: string, separators: string[]): string[] {
    const finalChunks: string[] = [];
    let separator = separators[separators.length - 1];
    let newSeparators: string[] = [];

    for (let i = 0; i < separators.length; i++) {
      const s = separators[i];
      if (s === '') {
        separator = s;
        break;
      }
      const re = new RegExp(escapeRegex(s));
      if (re.test(text)) {
        separator = s;
        newSeparators = separators.slice(i + 1);
        break;
      }
    }

    const splits = splitBySeparator(text, separator, this.keepSeparator);
    const goodSplits: string[] = [];
    const effSep = this.keepSeparator ? '' : separator;

    for (const piece of splits) {
      if (this.lengthFunction(piece) < this.chunkSize) {
        goodSplits.push(piece);
      } else {
        if (goodSplits.length > 0) {
          finalChunks.push(...this.mergeSplits(goodSplits, effSep));
          goodSplits.length = 0;
        }
        if (newSeparators.length === 0) {
          finalChunks.push(piece);
        } else {
          finalChunks.push(...this.recursiveSplit(piece, newSeparators));
        }
      }
    }
    if (goodSplits.length > 0) {
      finalChunks.push(...this.mergeSplits(goodSplits, effSep));
    }
    return finalChunks;
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Count `\n` in text[start, end). Used to map chunk offsets to line numbers. */
function countLines(text: string, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  return n;
}

function splitBySeparator(text: string, separator: string, keep: boolean): string[] {
  if (separator === '') return Array.from(text);
  if (!keep) {
    return text.split(new RegExp(escapeRegex(separator))).filter((s) => s !== '');
  }
  const parts = text.split(new RegExp(`(${escapeRegex(separator)})`));
  const merged: string[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    merged.push(parts[i] + (parts[i + 1] ?? ''));
  }
  if (parts[0]) merged.unshift(parts[0]);
  return merged.filter((s) => s !== '');
}
