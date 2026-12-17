import { createRequire } from 'node:module';

// Same createRequire trick as the kernel's sqlite-driver: esbuild leaves a
// createRequire-backed handle opaque to its ESM/CJS rewrites, so `@node-rs/jieba`
// (a native CJS addon) resolves the same way in both dist formats.
const requireBase = typeof __filename !== 'undefined' ? __filename : import.meta.url;
const nodeRequire = createRequire(requireBase);

/** Minimal shape of the bits of `@node-rs/jieba` (v2) we use. */
interface JiebaInstance {
  cut(text: string, hmm?: boolean): string[];
  cutForSearch(text: string, hmm?: boolean): string[];
}
interface JiebaModule {
  Jieba: { withDict(dict: Uint8Array): JiebaInstance };
}
interface JiebaDictModule {
  dict: Uint8Array;
}

/**
 * Tokenizer identity for the FTS index fingerprint. Bump when the segmenter's
 * output changes (package major, dictionary, cut mode) so stores re-tokenize.
 */
export const JIEBA_SEGMENTER_ID = 'jieba@2:dict:index=cutForSearch:query=cut';

/** Index-side and query-side CJK segmenters (see `TokenizerOptions.segmentCJKQuery`). */
export interface JiebaSegmenters {
  /** Fine-grained `cutForSearch`: whole word + sub-words, for index recall. */
  index: (run: string) => string[];
  /** Precise `cut`: whole words only, so queries don't hit cross-boundary false friends. */
  query: (run: string) => string[];
}

let cached: JiebaSegmenters | undefined;
let resolved = false;

/**
 * Build jieba segmenters backed by `@node-rs/jieba` (optional peerDependency).
 * Returns `undefined` when the package is not installed, so callers
 * transparently fall back to the kernel's built-in CJK bigram — the "missing
 * optional peer dep, degrade don't throw" convention (see capture.ts).
 *
 * Stopword filtering stays in the kernel (`DEFAULT_STOPWORDS`); jieba only
 * segments.
 *
 * v2's `new Jieba()` loads no dictionary (HMM-only guessing splits 怎么 → 怎/么),
 * so the bundled dictionary is loaded explicitly. That costs ~100ms, deferred to
 * the first CJK run so English-only hook processes never pay it.
 */
export function createJiebaSegmenters(): JiebaSegmenters | undefined {
  if (resolved) return cached;
  resolved = true;
  try {
    const mod = nodeRequire('@node-rs/jieba') as JiebaModule;
    const { dict } = nodeRequire('@node-rs/jieba/dict') as JiebaDictModule;
    if (typeof mod.Jieba?.withDict !== 'function' || !dict) return undefined;
    let jieba: JiebaInstance | undefined;
    const get = (): JiebaInstance => {
      jieba ??= mod.Jieba.withDict(dict);
      return jieba;
    };
    cached = {
      index: (run) => get().cutForSearch(run, true),
      query: (run) => get().cut(run, true),
    };
  } catch {
    // Not installed / failed to load — leave cached undefined so the caller
    // falls back to bigram.
    cached = undefined;
  }
  return cached;
}

/** Index-side segmenter only — kept for callers that tokenize one way. */
export function createJiebaSegmentCJK(): ((run: string) => string[]) | undefined {
  return createJiebaSegmenters()?.index;
}

/** Test-only: reset the module-resolution memo so a mock can be re-evaluated. */
export function _resetJiebaCache(): void {
  cached = undefined;
  resolved = false;
}
