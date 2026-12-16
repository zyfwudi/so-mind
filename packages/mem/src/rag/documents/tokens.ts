import type { LengthFunction } from './splitter.js';

/**
 * Zero-dependency token estimator for the tiered splitter's default sizing.
 *
 * Real tokenizers (tiktoken, gpt-tokenizer) are optional peer deps the kernel
 * refuses to hard-require. This gives a close-enough count so tier thresholds
 * ("≤4000 tokens keep whole") behave sanely out of the box; callers wanting
 * exact counts inject their own `lengthFunction`.
 *
 * Heuristic: CJK characters are ~1 token each; the remaining latin/ws span is
 * ~4 chars per token (OpenAI's rule of thumb for English). We count the two
 * populations separately instead of dividing total length, so a Chinese-heavy
 * document is not under-counted by 4x.
 */
const CJK_RE = /[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/g;

export const approxTokenLength: LengthFunction = (text) => {
  if (text.length === 0) return 0;
  const cjk = text.match(CJK_RE)?.length ?? 0;
  const rest = text.length - cjk;
  // Round up the latin span so short non-empty strings never score 0 tokens.
  return cjk + Math.ceil(rest / 4);
};
