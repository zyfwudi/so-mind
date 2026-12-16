import { approxTokenLength } from '../documents/tokens.js';
import type { Embedder } from './types.js';

export interface TruncateInfo {
  originalTokens: number;
  keptTokens: number;
}

export interface CleanTextOptions {
  /** Replace newlines with spaces. Default true — OpenAI's recommendation for `text-embedding-*`. */
  stripNewLines?: boolean;
  /** Collapse runs of whitespace into a single space and trim ends. Default true. */
  collapseWhitespace?: boolean;
  /** Hard cap in characters; longer text is truncated. Default 0 (disabled) — prefer `maxTokens`. */
  maxChars?: number;
  /**
   * Hard cap in estimated tokens ({@link approxTokenLength}); longer text is truncated.
   * Default {@link DEFAULT_EMBED_MAX_TOKENS}. Set 0 to disable. When both caps are set the stricter wins.
   */
  maxTokens?: number;
  /** Caller-supplied rule (e.g. strip URLs) applied after the built-in steps, before truncation. */
  transform?: (text: string) => string;
  /** Fired when truncation drops content. Pure observation — never changes the returned text. */
  onTruncate?: (info: TruncateInfo) => void;
}

/** 8192-token gateway limit × 0.75 safety factor (estimate undercounts code/URL/JSON). */
export const DEFAULT_EMBED_MAX_TOKENS = 6144;

/** Longest prefix of `text` whose estimated token count is <= maxTokens. */
function truncateToTokens(text: string, maxTokens: number): string {
  // approxTokenLength is monotonic in prefix length, so binary search is valid.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (approxTokenLength(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  // Do not leave half a surrogate pair at the cut.
  const last = text.charCodeAt(lo - 1);
  if (lo > 0 && last >= 0xd800 && last <= 0xdbff) lo -= 1;
  return text.slice(0, lo);
}

/**
 * Normalize a single string before it reaches an embedding provider. Order:
 * stripNewLines → collapseWhitespace+trim → transform → maxChars/maxTokens truncation.
 *
 * Pure function — safe to reuse anywhere. If cleaning empties the string, falls
 * back to the trimmed original so we never embed an empty input.
 */
export function cleanText(text: string, opts: CleanTextOptions = {}): string {
  const stripNewLines = opts.stripNewLines ?? true;
  const collapseWhitespace = opts.collapseWhitespace ?? true;
  const maxChars = opts.maxChars ?? 0;
  const maxTokens = opts.maxTokens ?? DEFAULT_EMBED_MAX_TOKENS;

  let out = text;
  if (stripNewLines) out = out.replace(/\n/g, ' ');
  if (collapseWhitespace) out = out.replace(/\s+/g, ' ').trim();
  if (opts.transform) out = opts.transform(out);
  if (out === '') out = text.trim();

  const before = out;
  if (maxChars > 0 && out.length > maxChars) out = out.slice(0, maxChars);
  if (maxTokens > 0 && approxTokenLength(out) > maxTokens) out = truncateToTokens(out, maxTokens);
  if (out !== before && opts.onTruncate) {
    opts.onTruncate({
      originalTokens: approxTokenLength(before),
      keptTokens: approxTokenLength(out),
    });
  }
  return out;
}

/**
 * Wrap an Embedder so every input is cleaned via {@link cleanText} first.
 * Query and document inputs get identical treatment (symmetric).
 *
 * Pure wrapper — does not change reported name/dimensions. Compose freely with
 * `withBatching` and `withInputPrefix`.
 */
export function withInputCleaning(provider: Embedder, opts: CleanTextOptions = {}): Embedder {
  const wrapped: Embedder = Object.create(provider);
  wrapped.embedQuery = (text) => provider.embedQuery(cleanText(text, opts));
  wrapped.embedDocuments = (texts) => provider.embedDocuments(texts.map((t) => cleanText(t, opts)));
  return wrapped;
}
