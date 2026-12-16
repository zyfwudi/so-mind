import { TextSplitter, type TextSplitterOptions } from './splitter.js';

/**
 * Minimal tokenizer contract the splitter needs. Deliberately structural so
 * js-tiktoken / gpt-tokenizer (optional peer deps) satisfy it without the
 * kernel importing — or hard-depending on — any tokenizer.
 */
export interface Tokenizer {
  encode(text: string): number[];
  decode(ids: number[]): string;
}

export interface TokenTextSplitterOptions extends TextSplitterOptions {
  /** Tokenizer used to encode/decode. Required — the kernel ships none. */
  tokenizer: Tokenizer;
}

/**
 * Token-exact splitter (ported from langchain's `TokenTextSplitter`). Unlike
 * the tiered/recursive splitters — where token counts only drive tier
 * decisions and `chunkSize` is a soft target — this guarantees every chunk is
 * at most `chunkSize` tokens by slicing the encoded id stream directly.
 *
 * Zero kernel dependency: the caller injects the {@link Tokenizer}.
 */
export class TokenTextSplitter extends TextSplitter {
  private readonly tokenizer: Tokenizer;

  constructor(opts: TokenTextSplitterOptions) {
    super(opts);
    if (!opts.tokenizer) {
      throw new Error('TokenTextSplitter: a tokenizer must be provided');
    }
    this.tokenizer = opts.tokenizer;
  }

  async splitText(text: string): Promise<string[]> {
    if (text === '') return [];
    const ids = this.tokenizer.encode(text);
    const chunks: string[] = [];
    let start = 0;
    while (start < ids.length) {
      const end = Math.min(start + this.chunkSize, ids.length);
      chunks.push(this.tokenizer.decode(ids.slice(start, end)));
      if (end === ids.length) break;
      // Step forward by chunkSize minus overlap; constructor guarantees > 0.
      start = end - this.chunkOverlap;
    }
    return chunks;
  }
}
