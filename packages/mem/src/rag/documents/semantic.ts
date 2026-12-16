import { TextSplitter, type TextSplitterOptions } from './splitter.js';

/**
 * Injected async embedding function — the seam that keeps the kernel IO-free.
 * Callers wire an `Embedder` (local, remote, or on-device) in from the agent
 * layer; the kernel never imports an embedding implementation itself.
 */
export type EmbedFn = (texts: string[]) => Promise<Float32Array[]>;

/** Where a semantic splitter decides to cut between adjacent sentences. */
export type SemanticBreakpointType = 'percentile' | 'stddev' | 'gradient';

export interface SemanticSplitterOptions extends TextSplitterOptions {
  /** Async embedding function used to score sentence-to-sentence distances. */
  embed: EmbedFn;
  /** Breakpoint strategy. Reserved — no concrete strategy ships this round. */
  breakpointType?: SemanticBreakpointType;
  /** Threshold for the chosen strategy (e.g. percentile 0..100). Reserved. */
  breakpointThreshold?: number;
  /** Override sentence pre-splitting. Defaults to {@link splitSentences}. */
  sentenceSplitter?: (text: string) => string[];
}

/**
 * Naive sentence pre-splitter: breaks after `.`/`!`/`?`/`…` (and CJK `。！？`)
 * followed by whitespace or end-of-text, keeping the terminator with its
 * sentence. Good enough as the unit of semantic grouping; callers wanting
 * linguistic accuracy inject their own via `sentenceSplitter`.
 */
export function splitSentences(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  return trimmed
    .split(/(?<=[.!?…。！？])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * Abstract base for embedding-driven semantic chunking. This round ships the
 * *seam* only — sentence pre-split, an async `embed` hook, and an abstract
 * {@link computeBreakpoints}. Real percentile/stddev/gradient breakpoint logic
 * lands later, gated by benchmark (per the repo's "Benchmark 先行" rule).
 *
 * Why not reuse `lengthFunction`: that hook is synchronous, but semantic
 * chunking needs to `await` embeddings. So `splitText` is async and calls the
 * injected {@link EmbedFn} directly, sidestepping the sync length path.
 *
 * A concrete subclass overrides {@link computeBreakpoints} to return the
 * sentence indices *after which* a chunk boundary should fall. The default
 * base behavior (no subclass strategy) falls back to returning each sentence
 * as its own group — it never throws, so the seam is safe to wire before a
 * real strategy exists.
 */
export abstract class SemanticSplitter extends TextSplitter {
  protected readonly embed: EmbedFn;
  protected readonly breakpointType: SemanticBreakpointType;
  protected readonly breakpointThreshold: number | undefined;
  protected readonly sentenceSplitter: (text: string) => string[];

  constructor(opts: SemanticSplitterOptions) {
    if (!opts.embed) {
      throw new Error('SemanticSplitter: an `embed` function must be provided');
    }
    super(opts);
    this.embed = opts.embed;
    this.breakpointType = opts.breakpointType ?? 'percentile';
    this.breakpointThreshold = opts.breakpointThreshold;
    this.sentenceSplitter = opts.sentenceSplitter ?? splitSentences;
  }

  /**
   * Return the sentence indices *after which* a chunk boundary falls, given the
   * per-sentence embeddings (index `i` = boundary between sentence `i` and
   * `i+1`). Subclasses implement the actual distance/threshold strategy.
   */
  protected abstract computeBreakpoints(embeddings: Float32Array[]): number[];

  async splitText(text: string): Promise<string[]> {
    const sentences = this.sentenceSplitter(text);
    if (sentences.length <= 1) return sentences;

    const embeddings = await this.embed(sentences);
    const breakpoints = this.computeBreakpoints(embeddings);
    return groupByBreakpoints(sentences, breakpoints);
  }
}

/** Join sentences into chunks, cutting after each breakpoint index. */
export function groupByBreakpoints(sentences: string[], breakpoints: number[]): string[] {
  if (sentences.length === 0) return [];
  const cuts = new Set(breakpoints);
  const chunks: string[] = [];
  let current: string[] = [];
  for (let i = 0; i < sentences.length; i++) {
    current.push(sentences[i]);
    if (cuts.has(i)) {
      chunks.push(current.join(' '));
      current = [];
    }
  }
  if (current.length > 0) chunks.push(current.join(' '));
  return chunks;
}
