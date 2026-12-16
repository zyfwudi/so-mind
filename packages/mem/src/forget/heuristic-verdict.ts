// A zero-dependency, pure-function verdict used as the *default* signal for
// telling logical contradiction (P vs ¬P) apart from mere duplication. This
// is a HEURISTIC, not real NLI: it keys on a negation-marker set and a
// hand-curated opposite-word/phrase table. It covers common engineering
// outcome reversals (including multi-word ones like "deployed" vs "rolled
// back" and "no longer valid") but is still bounded — it misses opposites not
// in the table and can false-positive on negation that doesn't flip meaning.
// Because deleting the wrong memory is worse than keeping a stale one, the
// sweep uses this only to *report* contradictions by default — never to drive
// deletion. For higher recall, inject a real entailment model via
// `SweepOptions.verdict` (kept out of the kernel to preserve its
// zero-external-dependency contract — wire the model in the agent/app layer)
// and flip `supersedeContradictions` on to act on it. See
// `packages/mem/src/forget/contradiction.ts` (`Verdict` type) for the shape.

export type VerdictLabel = 'duplicate' | 'contradiction' | 'unrelated';

export interface VerdictResult {
  label: VerdictLabel;
  reason?: string;
}

// Genuine negation cues only — matched as whole tokens (plus the "n't"
// contraction suffix), so "note" won't trip "not". Status words like "failed"
// or "broken" are NOT negations (they'd false-positive paraphrases like
// "is broken" vs "broke"); opposite outcomes are handled by OPPOSITE_WORDS.
const NEGATION_MARKERS = new Set([
  'not',
  'no',
  'never',
  'none',
  'without',
  'cannot',
  "can't",
  "won't",
  "doesn't",
  "didn't",
  "isn't",
  "wasn't",
  "aren't",
  "hasn't",
  "haven't",
]);

// Multi-word negation / cancellation phrases that flip a fact's truth but
// tokenize into innocuous words individually ("no longer" → "no"+"longer").
// Matched as whole-word substrings (see `phraseOccurs`). Kept to phrases that
// genuinely reverse state, not mere hedges.
const NEGATION_PHRASES = ['no longer', 'not any more', 'not anymore', 'opted out'];

// Bidirectional antonym pairs. Kept obvious on purpose — this table is the
// honest limit of the heuristic, not an attempt at exhaustive coverage. Each
// entry expresses an *outcome reversal* that recurs in engineering memory
// (a decision, a deployment, a permission, a metric flipping direction).
const OPPOSITE_WORDS: Array<[string, string]> = [
  ['broke', 'fixed'],
  ['broken', 'fixed'],
  ['start', 'stop'],
  ['started', 'stopped'],
  ['open', 'closed'],
  ['opened', 'closed'],
  ['enable', 'disable'],
  ['enabled', 'disabled'],
  ['pass', 'fail'],
  ['passed', 'failed'],
  ['active', 'inactive'],
  ['success', 'failure'],
  ['succeeded', 'failed'],
  ['up', 'down'],
  ['online', 'offline'],
  ['allow', 'deny'],
  ['allowed', 'denied'],
  ['true', 'false'],
  // Engineering outcome reversals the original table missed.
  ['add', 'remove'],
  ['added', 'removed'],
  ['create', 'delete'],
  ['created', 'deleted'],
  ['merge', 'revert'],
  ['merged', 'reverted'],
  ['approve', 'reject'],
  ['approved', 'rejected'],
  ['accept', 'reject'],
  ['accepted', 'rejected'],
  ['grant', 'revoke'],
  ['granted', 'revoked'],
  ['increase', 'decrease'],
  ['increased', 'decreased'],
  ['promote', 'demote'],
  ['promoted', 'demoted'],
  ['confirm', 'cancel'],
  ['confirmed', 'cancelled'],
  ['confirmed', 'canceled'],
  ['keep', 'drop'],
  ['kept', 'dropped'],
  ['include', 'exclude'],
  ['included', 'excluded'],
  ['valid', 'invalid'],
  ['deprecate', 'adopt'],
  ['deprecated', 'adopted'],
];

// Antonym pairs where at least one side is a phrase (tokenizes into multiple
// words), so they need whole-word-substring matching rather than the token
// set. The canonical case the assessment named: "deployed" vs "rolled back".
const OPPOSITE_PHRASES: Array<[string, string]> = [
  ['deployed', 'rolled back'],
  ['deploy', 'roll back'],
  ['shipped', 'rolled back'],
  ['rolled out', 'rolled back'],
  ['turned on', 'turned off'],
  ['signed in', 'signed out'],
  ['opted in', 'opted out'],
];

const OPPOSITE_INDEX = new Map<string, Set<string>>();
for (const [a, b] of OPPOSITE_WORDS) {
  if (!OPPOSITE_INDEX.has(a)) OPPOSITE_INDEX.set(a, new Set());
  if (!OPPOSITE_INDEX.has(b)) OPPOSITE_INDEX.set(b, new Set());
  OPPOSITE_INDEX.get(a)?.add(b);
  OPPOSITE_INDEX.get(b)?.add(a);
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .filter((t) => t.length > 0);
}

// Whole-word substring test on the normalized (lowercased, single-spaced) text
// — lets multi-word phrases ("rolled back", "no longer") match without a false
// hit inside a larger word.
function phraseOccurs(normalized: string, phrase: string): boolean {
  const re = new RegExp(`(^|\\W)${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\W|$)`);
  return re.test(normalized);
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ');
}

function negationTokens(tokens: string[]): Set<string> {
  const hits = new Set<string>();
  for (const t of tokens) {
    if (NEGATION_MARKERS.has(t) || t.endsWith("n't")) hits.add(t);
  }
  return hits;
}

// Overlap of non-negation content words. Used to gate the negation rule: two
// sentences must actually be about the same thing before one negating the
// other counts as a contradiction rather than an unrelated statement.
function contentOverlap(ta: string[], tb: string[]): number {
  const sa = new Set(ta.filter((t) => !NEGATION_MARKERS.has(t) && !t.endsWith("n't")));
  const sb = new Set(tb.filter((t) => !NEGATION_MARKERS.has(t) && !t.endsWith("n't")));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / Math.min(sa.size, sb.size);
}

/**
 * Classify two texts as duplicate / contradiction / unrelated using the
 * built-in heuristic. Never returns `unrelated` — it can't tell "different
 * topic" from "same topic, same claim" — so a low-similarity pair is simply
 * not surfaced by the caller's threshold. Returns `contradiction` only on a
 * negation asymmetry over shared content, or an antonym hit; otherwise
 * `duplicate`.
 */
export function heuristicVerdict(a: string, b: string): VerdictResult {
  const ta = tokenize(a);
  const tb = tokenize(b);

  // Antonym hit: one side has a word whose opposite appears on the other.
  const sb = new Set(tb);
  for (const t of ta) {
    const opps = OPPOSITE_INDEX.get(t);
    if (!opps) continue;
    for (const o of opps) {
      if (sb.has(o)) {
        return { label: 'contradiction', reason: `opposite:${t}/${o}` };
      }
    }
  }

  // Phrase antonym: at least one side is a multi-word outcome ("rolled back")
  // that single-token matching misses. Fires when one side has phrase X and
  // the other has its opposite Y (in either direction).
  const na = normalize(a);
  const nb = normalize(b);
  for (const [x, y] of OPPOSITE_PHRASES) {
    const xa = phraseOccurs(na, x);
    const ya = phraseOccurs(na, y);
    const xb = phraseOccurs(nb, x);
    const yb = phraseOccurs(nb, y);
    if ((xa && yb) || (ya && xb)) {
      return { label: 'contradiction', reason: `opposite-phrase:${x}/${y}` };
    }
  }

  // Negation asymmetry: same topic, but exactly one side is negated. Count both
  // single-token markers and multi-word negation phrases ("no longer").
  const negA = negationTokens(ta);
  const negB = negationTokens(tb);
  const phraseNegA = NEGATION_PHRASES.filter((p) => phraseOccurs(na, p));
  const phraseNegB = NEGATION_PHRASES.filter((p) => phraseOccurs(nb, p));
  const aNegated = negA.size > 0 || phraseNegA.length > 0;
  const bNegated = negB.size > 0 || phraseNegB.length > 0;
  const asymmetric = aNegated !== bNegated;
  if (asymmetric && contentOverlap(ta, tb) >= 0.5) {
    const markers = aNegated ? [...negA, ...phraseNegA] : [...negB, ...phraseNegB];
    return { label: 'contradiction', reason: `negation:${markers.join(',')}` };
  }

  return { label: 'duplicate' };
}

/**
 * Adapter turning `heuristicVerdict` into the `(a, b) => VerdictLabel` shape
 * the sweep's contradiction detectors accept, reading each item's `content`.
 * This is the default injected when no external verdict is supplied.
 */
export function defaultVerdict<T extends { content: string }>(a: T, b: T): VerdictLabel {
  return heuristicVerdict(a.content, b.content).label;
}
