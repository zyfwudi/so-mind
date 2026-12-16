import type { QueryExpander } from './multi-query.js';

/**
 * A concrete, zero-cost `QueryExpander` — the "car" for the already-built
 * `MultiQueryRetriever` "road". Pure rules only (no LLM, no IO), so it can be a
 * default-on candidate. Three cheap moves:
 *
 *   1. synonym expansion — a small built-in map + caller overrides,
 *   2. entity extraction — CamelCase / Capitalized tokens surfaced as their own
 *      keyword variant (helps the fts/graph routes),
 *   3. time-word specification — relative phrases ("last week") turned into an
 *      absolute range, emitted both as a text variant AND as a structured
 *      `TimeRange` for downstream `temporalQuery` routing (step 9).
 *
 * The LLM expander (semantic rewrite) is a separate agent-side, opt-in callback
 * — deliberately NOT here.
 */

export interface TimeRange {
  /** Inclusive start (unix ms). */
  start: number;
  /** Exclusive end (unix ms). */
  end: number;
  /** The phrase that produced this range (e.g. `last week`). */
  phrase: string;
}

export interface RuleExpanderOptions {
  /**
   * Synonym groups. Each key maps to alternatives; a query word matching the
   * key (case-insensitive) yields a variant with the synonym substituted.
   * Merged over the small built-in set.
   */
  synonyms?: Record<string, string[]>;
  /** Cap on generated variants (excludes the original). Default 6. */
  maxVariants?: number;
  /** Clock override for relative time resolution (tests). Default `Date.now()`. */
  now?: number;
}

export interface RuleExpansion {
  /** Query variants (does NOT include the original). */
  variants: string[];
  /** Absolute time ranges extracted from relative phrases, if any. */
  timeRanges: TimeRange[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const BUILTIN_SYNONYMS: Record<string, string[]> = {
  bug: ['defect', 'issue'],
  fix: ['resolve', 'patch'],
  error: ['failure', 'exception'],
  config: ['configuration', 'settings'],
  doc: ['documentation', 'docs'],
  auth: ['authentication', 'authorization'],
};

// CamelCase or Capitalized tokens — a cheap named-entity proxy, mirrors
// query-router's ENTITY_TOKEN_RE intent.
const ENTITY_TOKEN_RE = /\b([A-Z][a-zA-Z0-9]*(?:[A-Z][a-zA-Z0-9]*)*)\b/g;

/**
 * Resolve a relative time phrase against `now`. Returns null when the phrase
 * isn't recognized. Ranges are half-open `[start, end)`.
 */
function resolveTimePhrase(phrase: string, now: number): TimeRange | null {
  const p = phrase.toLowerCase();
  const dayStart = (ms: number) => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const today = dayStart(now);
  switch (p) {
    case 'today':
      return { start: today, end: today + MS_PER_DAY, phrase };
    case 'yesterday':
      return { start: today - MS_PER_DAY, end: today, phrase };
    case 'this week':
      return { start: today - 7 * MS_PER_DAY, end: now + MS_PER_DAY, phrase };
    case 'last week':
      return { start: today - 14 * MS_PER_DAY, end: today - 7 * MS_PER_DAY, phrase };
    case 'this month':
      return { start: today - 30 * MS_PER_DAY, end: now + MS_PER_DAY, phrase };
    case 'last month':
      return { start: today - 60 * MS_PER_DAY, end: today - 30 * MS_PER_DAY, phrase };
    default:
      return null;
  }
}

const TIME_PHRASES = [
  'today',
  'yesterday',
  'this week',
  'last week',
  'this month',
  'last month',
];

/**
 * Run the pure rule expansion, returning both text variants and any structured
 * time ranges. Use this when you need the time ranges (e.g. to feed
 * `temporalQuery`); use `ruleExpander()` when you only need the `QueryExpander`
 * shape for `MultiQueryRetriever`.
 */
export function expandQuery(query: string, opts: RuleExpanderOptions = {}): RuleExpansion {
  const now = opts.now ?? Date.now();
  const maxVariants = opts.maxVariants ?? 6;
  const synonyms = { ...BUILTIN_SYNONYMS, ...(opts.synonyms ?? {}) };

  const variants = new Set<string>();
  const timeRanges: TimeRange[] = [];
  const lower = query.toLowerCase();

  // 1. Synonym substitution — one variant per (word, synonym) hit.
  const words = query.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const key = words[i].toLowerCase().replace(/[^a-z0-9]/g, '');
    const alts = synonyms[key];
    if (!alts) continue;
    for (const alt of alts) {
      const swapped = [...words];
      swapped[i] = alt;
      variants.add(swapped.join(' '));
    }
  }

  // 2. Entity extraction — surface entity tokens as a compact keyword variant.
  const entities = Array.from(query.matchAll(ENTITY_TOKEN_RE)).map((m) => m[0]);
  if (entities.length > 0) {
    const joined = entities.join(' ');
    if (joined !== query.trim()) variants.add(joined);
  }

  // 3. Time-word specification — relative phrase → absolute range + a variant
  // that appends the resolved ISO date span, so text retrieval also benefits.
  for (const phrase of TIME_PHRASES) {
    if (!lower.includes(phrase)) continue;
    const range = resolveTimePhrase(phrase, now);
    if (!range) continue;
    timeRanges.push(range);
    const iso = `${new Date(range.start).toISOString().slice(0, 10)}..${new Date(range.end).toISOString().slice(0, 10)}`;
    variants.add(query.replace(new RegExp(phrase, 'i'), iso));
  }

  return {
    variants: Array.from(variants).slice(0, maxVariants),
    timeRanges,
  };
}

/**
 * Build a `QueryExpander` (the `MultiQueryRetriever` callback shape) from the
 * pure rules. Drops the structured time ranges — callers who need them call
 * `expandQuery` directly.
 */
export function ruleExpander(opts: RuleExpanderOptions = {}): QueryExpander {
  return (query: string) => expandQuery(query, opts).variants;
}
