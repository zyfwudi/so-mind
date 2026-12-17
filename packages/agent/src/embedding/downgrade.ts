import type { Embedder } from '@so-memory/mem';

export interface InputDowngradeOptions {
  /**
   * Fraction of the input kept on the retry. 0.5 halves it; the estimate that
   * sized the first attempt was wrong, so halving is deliberately blunt.
   */
  factor?: number;
  /** Observation seam; fires once per text that had to be shortened. */
  onDowngrade?: (info: { originalChars: number; keptChars: number }) => void;
}

const DEFAULT_FACTOR = 0.5;

/**
 * Provider errors that mean "this input is too long", as opposed to a transport
 * or auth fault. Matched on the message because every adapter in this layer
 * shapes over-length failures as plain `Error`s (the kernel's `HttpEmbedder`
 * deliberately does not define a typed transport error for `parse` failures).
 */
const OVER_LENGTH_RE =
  /maximum input length|maximum length|max(?:imum)? tokens|too many tokens|input is too long|context length/i;

/**
 * Second line of defence behind `cleanText`: if a provider still rejects an
 * input for being too long, shorten every text and retry **once**. The estimate
 * that sized the first attempt (roughly 4 chars/token) undercounts code, URLs
 * and JSON, so a 6144-"token" cap can still exceed a real 8192-token limit.
 *
 * Retries exactly once and never swallows: a second failure is rethrown, so the
 * caller sees the ultimate cause rather than a silently truncated embedding.
 * Shortening is lossy and thus last-resort only — cut text never reaches the
 * store unless the provider accepts it.
 */
export function withInputDowngrade(provider: Embedder, opts: InputDowngradeOptions = {}): Embedder {
  const factor = opts.factor ?? DEFAULT_FACTOR;

  const shorten = (text: string): string => {
    let kept = Math.max(1, Math.floor(text.length * factor));
    // Do not leave half a surrogate pair at the cut (same guard as `cleanText`).
    const last = text.charCodeAt(kept - 1);
    if (kept > 1 && last >= 0xd800 && last <= 0xdbff) kept -= 1;
    return text.slice(0, kept);
  };

  async function attempt<T>(texts: string[], run: (t: string[]) => Promise<T>): Promise<T> {
    try {
      return await run(texts);
    } catch (err) {
      if (!OVER_LENGTH_RE.test((err as Error)?.message ?? '')) throw err;
      const kept = texts.map(shorten);
      const report = opts.onDowngrade;
      if (report) {
        for (let i = 0; i < texts.length; i++) {
          report({ originalChars: texts[i].length, keptChars: kept[i].length });
        }
      }
      return await run(kept);
    }
  }

  const wrapped: Embedder = Object.create(provider);
  wrapped.embedDocuments = (texts) => attempt(texts, (t) => provider.embedDocuments(t));
  wrapped.embedQuery = (text) => attempt([text], (t) => provider.embedQuery(t[0])).then((v) => v);
  return wrapped;
}
