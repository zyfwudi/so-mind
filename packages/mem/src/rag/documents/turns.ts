import { MarkdownTextSplitter } from './markdown.js';
import { type LengthFunction, TextSplitter, type TextSplitterOptions } from './splitter.js';
import { approxTokenLength } from './tokens.js';

export interface TurnAwareSplitterOptions extends TextSplitterOptions {
  /**
   * Target upper bound, in estimated tokens, for a packed chunk. Defaults to
   * `chunkSize` (1000). A turn that alone exceeds it is split internally rather
   * than emitted oversized.
   */
  chunkTokens?: number;
  /**
   * Extra role names to treat as turn starts in addition to
   * {@link DEFAULT_TURN_ROLES}, e.g. `['developer']` for a bespoke chat format.
   */
  roles?: string[];
  /** Turn-prefix pattern override. Must be anchored with `^` and capture the role. */
  turnPattern?: RegExp;
  /**
   * Number of trailing turns from the previous chunk to repeat at the start of
   * the next. Overlapping by whole turns keeps sentences intact; `0` (default)
   * means no overlap.
   */
  overlapTurns?: number;
}

/** Roles recognised as a turn start out of the box. */
export const DEFAULT_TURN_ROLES = ['user', 'assistant', 'system', 'tool'] as const;

const DEFAULT_ROLE_ALT = DEFAULT_TURN_ROLES.join('|');

/** 1-indexed inclusive span of turns a chunk covers, relative to its parent. */
export interface TurnRange {
  from: number;
  to: number;
}

/** Metadata `TurnAwareSplitter` adds on top of {@link ChunkMetadata}. */
export interface TurnChunkMetadata {
  turnRange?: TurnRange;
}

interface Turn {
  /** Verbatim `[role] content` text, including its `[role] ` prefix. */
  text: string;
  /** 0-based index of this turn in the parent (1-based in `turnRange`). */
  index: number;
}

/** A turn plus its resolved offset in the parent text. */
interface TurnSpan extends Turn {
  at: number;
}

/**
 * Token-aware splitter for chat transcripts — the `[role] content` blocks joined
 * by blank lines that `remember` writes for a session.
 *
 * Packs whole turns greedily up to `chunkTokens` so a turn is never cut in
 * half; only a single turn that exceeds the budget on its own is drilled into
 * by the recursive markdown splitter. Every chunk records the turn span it
 * covers (`turnRange`), which is the character-offset-free locator the
 * comparable systems lack — it points back at the exact turns to re-read.
 *
 * Pure kernel class: no IO, no LLM. Input with no `[role]` markers degrades to
 * plain recursive splitting, so it is safe to install as a general-purpose
 * splitter.
 */
export class TurnAwareSplitter extends TextSplitter {
  private readonly chunkTokens: number;
  private readonly turnRe: RegExp;
  private readonly overlapTurns: number;
  private spanCacheText?: string;
  private spanCacheSpans?: TurnSpan[];

  constructor(opts: TurnAwareSplitterOptions = {}) {
    const lengthFunction: LengthFunction = opts.lengthFunction ?? approxTokenLength;
    super({ ...opts, lengthFunction });
    this.chunkTokens = opts.chunkTokens ?? this.chunkSize;
    const alt = opts.roles?.length ? opts.roles.join('|') : DEFAULT_ROLE_ALT;
    // Without the `m` flag `^` would only match the start of the whole string,
    // so only the first turn would ever be recognised.
    const source = opts.turnPattern?.source ?? `^\\[(?:${alt})\\] `;
    this.turnRe = new RegExp(source, 'm');
    this.overlapTurns = opts.overlapTurns ?? 0;
  }

  async splitText(text: string): Promise<string[]> {
    const trimmed = text.trim();
    if (trimmed === '') return [];
    if (this.lengthFunction(trimmed) <= this.chunkTokens) return [trimmed];

    const turns = this.parseTurns(trimmed);
    // No recognised turn markers → generic structure-aware fallback.
    if (turns.length < 2) return this.recursiveSplit(trimmed);

    return this.packTurns(turns);
  }

  /** Split on turn boundaries, keeping each `[role] ` prefix with its content. */
  private parseTurns(text: string): Turn[] {
    const re = new RegExp(this.turnRe.source, 'gm');
    const starts: number[] = [];
    let m: RegExpExecArray | null = re.exec(text);
    while (m !== null) {
      // `^` in multiline mode also matches after a `\n` inside a turn, so a
      // `[user]`-looking line quoted inside a message would falsely split;
      // requiring a blank line before it keeps turns intact.
      const atStart = starts.length === 0 && m.index === 0;
      const afterBlank = m.index >= 2 && text.slice(m.index - 2, m.index) === '\n\n';
      if (atStart || afterBlank) starts.push(m.index);
      m = re.exec(text);
    }
    if (starts.length === 0) return [];

    const turns: Turn[] = [];
    for (let i = 0; i < starts.length; i++) {
      const from = starts[i];
      const to = i + 1 < starts.length ? starts[i + 1] : text.length;
      const sliced = text.slice(from, to).trim();
      if (sliced !== '') turns.push({ text: sliced, index: turns.length });
    }
    return turns;
  }

  /** Greedily pack turns into `chunkTokens`-bounded chunks, splitting oversized turns. */
  private async packTurns(turns: Turn[]): Promise<string[]> {
    const out: string[] = [];
    let current: Turn[] = [];
    let currentTokens = 0;
    const separatorTokens = this.lengthFunction('\n\n');

    for (const turn of turns) {
      const turnTokens = this.lengthFunction(turn.text);

      if (turnTokens > this.chunkTokens) {
        if (current.length > 0) {
          out.push(joinTurns(current));
          current = [];
          currentTokens = 0;
        }
        // One turn larger than the whole budget (long paste / code block).
        out.push(...(await this.recursiveSplit(turn.text)));
        continue;
      }

      const addedTokens = current.length === 0 ? turnTokens : turnTokens + separatorTokens;
      if (current.length > 0 && currentTokens + addedTokens > this.chunkTokens) {
        out.push(joinTurns(current));
        current = this.overlapTurns > 0 ? current.slice(-this.overlapTurns) : [];
        currentTokens = current.length > 0 ? this.lengthFunction(joinTurns(current)) : 0;
      }
      current.push(turn);
      currentTokens += addedTokens;
    }
    if (current.length > 0) out.push(joinTurns(current));
    return out;
  }

  private recursiveSplit(text: string): Promise<string[]> {
    // The base default overlap (200) can exceed a small `chunkTokens`; clamp so
    // the recursive splitter's `overlap < size` invariant always holds.
    const chunkSize = Math.max(1, this.chunkTokens);
    const chunkOverlap = Math.min(this.chunkOverlap, Math.floor(chunkSize / 4));
    return new MarkdownTextSplitter({
      chunkSize,
      chunkOverlap,
      lengthFunction: this.lengthFunction,
    }).splitText(text);
  }

  /**
   * Resolve the 1-indexed turn span the chunk occupying `[start, end)` covers.
   * A chunk starts at its first turn and ends where the next turn begins, so
   * `first` is the last turn starting at or before `start` and `last` is the
   * last turn starting before `end`. An interior slice of an oversized turn
   * resolves to that single turn.
   */
  protected override extraMetadataFor(
    text: string,
    start: number,
    end: number,
  ): Record<string, unknown> | undefined {
    const spans = this.turnSpans(text);
    if (spans.length === 0) return undefined;
    let first = -1;
    let last = -1;
    for (const span of spans) {
      if (span.at <= start) first = span.index;
      if (span.at < end) last = span.index;
      else break;
    }
    if (first < 0 || last < 0) return undefined;
    return { turnRange: { from: first + 1, to: last + 1 } };
  }

  /** Turn start offsets, cached because `splitDocuments` asks once per chunk. */
  private turnSpans(text: string): TurnSpan[] {
    if (this.spanCacheText !== text) {
      const spans: TurnSpan[] = [];
      let offset = 0;
      for (const turn of this.parseTurns(text.trim())) {
        const at = text.indexOf(turn.text, offset);
        if (at < 0) continue;
        offset = at + 1;
        spans.push({ ...turn, at });
      }
      this.spanCacheText = text;
      this.spanCacheSpans = spans;
    }
    return this.spanCacheSpans ?? [];
  }
}

function joinTurns(turns: Turn[]): string {
  return turns.map((t) => t.text).join('\n\n');
}
