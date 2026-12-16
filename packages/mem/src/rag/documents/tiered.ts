import {
  type HeadingCrumb,
  type HeadingEntry,
  buildHeadingIndex,
  headersAt,
  headingPathAt,
} from './heading-path.js';
import { MarkdownTextSplitter } from './markdown.js';
import { type LengthFunction, TextSplitter, type TextSplitterOptions } from './splitter.js';
import { approxTokenLength } from './tokens.js';

export interface TieredMarkdownSplitterOptions extends TextSplitterOptions {
  /** ≤ this many tokens → keep the whole document as one chunk. Default {@link DEFAULT_SMALL_DOC_TOKENS}. */
  smallDocTokens?: number;
  /** ≤ this many tokens (and > smallDocTokens) → split on level-1 `#` headings only. */
  headingSplitTokens?: number;
  /**
   * Target upper bound, in estimated tokens, for a single recursively-split
   * chunk (tiers 2/3). Defaults to `chunkSize` so the token unit is explicit:
   * this splitter's default `lengthFunction` is {@link approxTokenLength}, so a
   * bare `chunkSize: 1000` already means ~1000 tokens (~4000 English chars).
   */
  chunkTokens?: number;
}

const DEFAULT_SMALL_DOC_TOKENS = 4000;
const DEFAULT_HEADING_SPLIT_TOKENS = 8000;

/**
 * Token-tiered markdown splitter (borrowed from the knowledage ETL, kept as a
 * pure kernel function — no IO, no LLM).
 *
 * Three tiers by whole-document token count:
 *   - ≤ smallDocTokens      → 1 chunk, document kept intact (small-file integrity)
 *   - ≤ headingSplitTokens  → split on level-1 `#` headings only
 *   - >  headingSplitTokens → recursive markdown drilldown (# → ## → \n\n → …)
 *
 * Sizing defaults to {@link approxTokenLength}; inject `lengthFunction` for an
 * exact tokenizer. `chunkSize`/`chunkOverlap` only drive the tier-3 recursive
 * pass — tiers 1 and 2 never fragment below a heading.
 */
export class TieredMarkdownSplitter extends TextSplitter {
  private readonly smallDocTokens: number;
  private readonly headingSplitTokens: number;
  private readonly markdownOpts: TextSplitterOptions;
  private headingCacheText?: string;
  private headingCacheIndex?: HeadingEntry[];

  constructor(opts: TieredMarkdownSplitterOptions = {}) {
    const lengthFunction: LengthFunction = opts.lengthFunction ?? approxTokenLength;
    super({ ...opts, lengthFunction });
    this.smallDocTokens = opts.smallDocTokens ?? DEFAULT_SMALL_DOC_TOKENS;
    this.headingSplitTokens = opts.headingSplitTokens ?? DEFAULT_HEADING_SPLIT_TOKENS;
    if (this.smallDocTokens > this.headingSplitTokens) {
      throw new Error(
        `smallDocTokens (${this.smallDocTokens}) must be <= headingSplitTokens (${this.headingSplitTokens})`,
      );
    }
    // `chunkTokens` is an explicit alias for `chunkSize` in the token unit; keep
    // both so callers reading the option name get the intent without the base
    // class having to know about tokens.
    const recursive = {
      chunkSize: opts.chunkTokens ?? this.chunkSize,
      chunkOverlap: this.chunkOverlap,
    };
    // Same size, but markdown separators (`\n# ` …) so the no-heading fallback
    // still drills on structure before it falls back to raw `\n\n`/`\n`/space.
    this.markdownOpts = {
      ...recursive,
      lengthFunction,
      keepSeparator: true,
    };
  }

  protected override headingPathFor(text: string, offset: number): string[] | undefined {
    return headingPathAt(this.index(text), offset);
  }

  protected override headersFor(text: string, offset: number): HeadingCrumb[] | undefined {
    return headersAt(this.index(text), offset);
  }

  private index(text: string): HeadingEntry[] {
    if (this.headingCacheText !== text) {
      this.headingCacheText = text;
      this.headingCacheIndex = buildHeadingIndex(text);
    }
    return this.headingCacheIndex ?? [];
  }

  async splitText(text: string): Promise<string[]> {
    const trimmed = text.trim();
    if (trimmed === '') return [];

    const total = this.lengthFunction(trimmed);
    if (total <= this.smallDocTokens) return [trimmed];
    if (total <= this.headingSplitTokens) {
      const byHeading = splitByLevel1Heading(trimmed);
      // Heading split is a no-op when there is no level-1 heading — that is the
      // chat-log / plain-text case. Returning one oversized chunk would push the
      // whole document through the embedder as a single input, so drill down
      // instead. Any actual split (even an uneven one) is respected as-is.
      if (byHeading.length > 1) return byHeading;
      return this.recursiveMarkdownSplit(trimmed);
    }

    return this.recursiveMarkdownSplit(trimmed);
  }

  /**
   * Shared tier-3 / no-heading-fallback pass. Markdown separators first (so `# `
   * boundaries inside a large section still win), then the generic `\n\n`/`\n`/
   * space/single-char ladder.
   */
  private recursiveMarkdownSplit(text: string): Promise<string[]> {
    return new MarkdownTextSplitter(this.markdownOpts).splitText(text);
  }
}

/**
 * Split before every line-start level-1 heading (`# `), keeping the heading
 * attached to the section it introduces. Content before the first heading
 * becomes its own leading chunk. `## `/`### ` are left untouched, and `# `
 * lines inside fenced code blocks (``` / ~~~) are NOT treated as headings.
 */
function splitByLevel1Heading(text: string): string[] {
  const lines = text.split('\n');
  const chunks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  let fenceMarker = '';
  for (const line of lines) {
    const trimmed = line.trimStart();
    const fence = /^(```+|~~~+)/.exec(trimmed);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
    }
    // A level-1 heading outside a fence starts a new chunk.
    if (!inFence && /^# /.test(line) && current.length > 0) {
      chunks.push(current.join('\n').trim());
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) chunks.push(current.join('\n').trim());
  return chunks.filter((s) => s !== '');
}
