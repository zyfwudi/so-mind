import type { Embedder } from './types.js';

export interface InputPrefixes {
  /** Prepended before embedding a query, e.g. `'query: '` for e5. */
  query: string;
  /** Prepended before embedding a document, e.g. `'passage: '` for e5. */
  document: string;
}

/**
 * Turn a symmetric text embedder into an asymmetric one by prepending
 * role-specific prefixes (the e5/bge/gte convention: `query:` / `passage:`).
 *
 * Marks the result `asymmetric = true`. Pure wrapper — reported name and
 * dimensions are unchanged. Not wired into the default pipeline; provided so a
 * prefix-tuned model works out of the box when one is configured.
 */
export function withInputPrefix(provider: Embedder, prefixes: InputPrefixes): Embedder {
  const wrapped: Embedder = Object.create(provider);
  Object.defineProperty(wrapped, 'asymmetric', { value: true, enumerable: true });
  wrapped.embedQuery = (text) => provider.embedQuery(`${prefixes.query}${text}`);
  wrapped.embedDocuments = (texts) =>
    provider.embedDocuments(texts.map((t) => `${prefixes.document}${t}`));
  return wrapped;
}

/**
 * Recommended `query:`/`passage:` prefixes for a model that follows the e5/bge/gte
 * asymmetric convention, or `undefined` for symmetric models (OpenAI, Qwen v3).
 * Wrap with {@link withInputPrefix} when this returns a value. Single source of
 * truth for the "does this model want prefixes" decision.
 *
 * Keyed on the model name only — no protocol knowledge — so it stays useful to
 * any provider, kernel-side or agent-side.
 */
export function recommendedInputPrefixes(model: string | undefined): InputPrefixes | undefined {
  if (!model) return undefined;
  return /(^|[/_-])(bge|e5|gte)([/_-]|$)/i.test(model)
    ? { query: 'query: ', document: 'passage: ' }
    : undefined;
}
