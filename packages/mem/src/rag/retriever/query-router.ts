import { rrfFuse } from '../../hybrid/fusion.js';
import {
  adaptiveFuseWeights,
  type AdaptiveWeightOptions,
  type StreamSignal,
} from '../../hybrid/adaptive-weight.js';
import {
  confidenceFactor,
  type ConfidenceRerankOptions,
  type ConfidenceSignal,
  type GraphConflictSignal,
} from '../../hybrid/confidence-rerank.js';
import type { FusionOptions, RetrievalHit } from '../../hybrid/types.js';
import type { MemoryLayer } from '../../layers.js';
import type { DocumentInterface, QueryInput } from '../types.js';
import { normalizeQuery } from '../types.js';
import type { RetrievalExplain, RetrievedDocument, Retriever } from './types.js';

/**
 * Confidence-rerank wiring for the router. Signals are resolved metadata-first,
 * store-second: `signalOf` reads a per-hit signal off `doc.metadata`, and any
 * hit it can't resolve is batch-looked-up via `resolve`. Either may be omitted.
 */
export interface ConfidenceRerankConfig<M extends Record<string, unknown> = Record<string, unknown>>
  extends ConfidenceRerankOptions {
  /**
   * Extract a confidence signal from a hit's document metadata. Return
   * `undefined` to defer to `resolve`. Defaults to reading the conventional
   * `strength` / `importance` / `supersededBy` keys off `doc.metadata`.
   */
  signalOf?: (doc: DocumentInterface<M>) => ConfidenceSignal | undefined;
  /**
   * Batch store fallback for hits `signalOf` didn't resolve. Keyed by the same
   * order as `ids`; return `undefined` per id when the store has nothing.
   */
  resolve?: (ids: string[]) => Promise<Array<ConfidenceSignal | undefined>>;
  /**
   * Graph-conflict lookup for every hit, merged on top of whatever `signalOf`
   * / `resolve` produced (a memory can be both fresh and contradicted). Keyed
   * like `resolve`. `Memory` wires this when it has a graph.
   */
  graphSignal?: (ids: string[]) => Promise<Array<GraphConflictSignal | undefined>>;
}

/**
 * Default metadata reader: pulls the conventional confidence keys off a doc's
 * metadata. `supersededBy` (set by the interference sweep) maps to
 * `superseded: true`. Returns undefined when none of the keys are present, so
 * resolution falls through to the store.
 */
function defaultSignalOf<M extends Record<string, unknown>>(
  doc: DocumentInterface<M>,
): ConfidenceSignal | undefined {
  const m = doc.metadata as Record<string, unknown> | undefined;
  if (!m) return undefined;
  const strength = typeof m.strength === 'number' ? m.strength : undefined;
  const importance = typeof m.importance === 'number' ? m.importance : undefined;
  const superseded = m.supersededBy != null ? true : undefined;
  if (strength === undefined && importance === undefined && superseded === undefined) {
    return undefined;
  }
  return { strength, importance, superseded };
}

/** Signals extracted from a query, used by routing rules. */
export interface QueryFeatures {
  text: string;
  /** Word count: whitespace-split, with CJK runs counted at ~2 chars per word. */
  wordCount: number;
  /** Character length. */
  charCount: number;
  /** True when the query looks like a bag of keywords (short, no punctuation). */
  looksKeyword: boolean;
  /** True when the query reads like a natural-language question. */
  looksQuestion: boolean;
  /** Uppercase / CamelCase tokens — a cheap named-entity proxy. */
  entityLikeTokens: string[];
  /** Raw normalized query object, so custom rules can inspect filter/vector. */
  raw: ReturnType<typeof normalizeQuery>;
}

export interface Route<M extends Record<string, unknown> = Record<string, unknown>> {
  /** Retriever this route dispatches to. */
  retriever: Retriever<M>;
  /**
   * Base weight for this route's RRF contribution. `pick` may override it
   * per-query, or return 0 to skip the route.
   */
  weight?: number;
  /** Optional stable name used in RRF stream keys and hit source labels. */
  name?: string;
  /**
   * Conceptual layer this route predominantly surfaces. Consumed only by
   * layer-aware rules (e.g. `layerAwareRule`); it is a hint into the rule
   * pipeline, never a hard filter. Absent = the route has no layer bias.
   */
  layer?: MemoryLayer;
}

/**
 * Rule receives extracted features and either returns a numeric weight
 * (0 skips the route) or `undefined` to fall back to the base weight.
 */
export type RouteRule<M extends Record<string, unknown> = Record<string, unknown>> = (
  features: QueryFeatures,
  route: Route<M>,
) => number | undefined;

export interface QueryRouterOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  /** Named routes. The `name` is used as the RRF stream key. */
  routes: Record<string, Route<M>>;
  /**
   * Rules run in order per route. First rule returning a number wins for
   * that route. Missing / all-undefined falls back to the route's base
   * weight. When you want a rule that gates *all* routes, put it as the
   * first rule and have it return 0 when the query doesn't match.
   */
  rules?: Array<{ target: '*' | string; rule: RouteRule<M> }>;
  /** Fetch this many hits per route before fusion. Default 20. */
  perRouteK?: number;
  /** Final k after fusion. Default 8. */
  k?: number;
  fusion?: FusionOptions;
  name?: string;
  /**
   * Score-distribution-aware fusion. When enabled, each surviving route's
   * RRF weight is multiplied by factors derived from its score shape on this
   * query (a steep cliff → higher weight, a flat distribution → lower). The
   * route-rule weight is used as the base. Off by default — recall then
   * behaves exactly as the fixed-weight fusion it always has.
   *   - `true`: use default `AdaptiveWeightOptions`.
   *   - an options object: tune the bounds.
   *   - `false` / omitted: no adaptation.
   */
  adaptive?: boolean | AdaptiveWeightOptions;
  /**
   * When true, attach an `explain` payload to each fused hit: winner route,
   * the query-level fusion weights (and their adaptive derivation when
   * `adaptive` is on), and the hit's own per-stream rank / score / RRF term.
   * Off by default to keep the hit payload lean.
   */
  explain?: boolean;
  /**
   * Metadata key naming the source a hit belongs to. When set, every route's
   * hits are collapsed to `metadata[sourceIdKey] ?? doc.id` before fusion (best
   * hit per source wins, ranks recomputed), so a chunk from the vector arm and
   * its parent from the FTS arm fuse as ONE candidate instead of competing as
   * two. Omitted → hits fuse on `doc.id` as-is.
   */
  sourceIdKey?: string;
  /**
   * Confidence-aware post-fusion reranking. When set, each fused hit's score is
   * multiplied by a bounded confidence factor derived from storage-side signals
   * (decayed strength, importance, recency, supersededBy) so stale / superseded
   * / low-strength memories sink in the top-k without being dropped. Applied
   * AFTER `rrfFuse`, so it never touches the rank-only fusion contract. Off by
   * default — recall then behaves exactly as before.
   *   - `true`: default options, signals read from `doc.metadata` only.
   *   - a config object: tune bounds and supply `signalOf` / store `resolve`.
   */
  confidence?: boolean | ConfidenceRerankConfig<M>;
}

/**
 * Feature-driven router. Instead of asking an LLM to convert natural
 * language into a metadata filter (SelfQuery), the router inspects a few
 * cheap signals on the query and dials the RRF weight of each downstream
 * retriever accordingly. Then it runs the surviving routes concurrently
 * and fuses.
 *
 * Typical setup:
 *   const router = new QueryRouterRetriever({
 *     routes: {
 *       vector: { retriever: vectorRetriever, weight: 1.0 },
 *       fts:    { retriever: ftsRetriever,    weight: 0.6 },
 *       graph:  { retriever: graphRetriever,  weight: 0.5 },
 *     },
 *     rules: [
 *       { target: 'fts',    rule: (f) => f.looksKeyword ? 1.5 : undefined },
 *       { target: 'vector', rule: (f) => f.looksQuestion ? 1.5 : undefined },
 *       { target: 'graph',  rule: (f) => f.entityLikeTokens.length ? 1.5 : 0 },
 *     ],
 *   });
 *
 * Simpler than SelfQuery, doesn't require an LLM call, and composes with
 * any `Retriever` — including HybridRetriever, HydeRetriever, etc.
 */
export class QueryRouterRetriever<M extends Record<string, unknown> = Record<string, unknown>>
  implements Retriever<M>
{
  readonly name: string;
  private readonly routes: Record<string, Route<M>>;
  private readonly rules: Array<{ target: '*' | string; rule: RouteRule<M> }>;
  private readonly perRouteK: number;
  private readonly defaultK: number;
  private readonly fusion: FusionOptions;
  private readonly adaptive: false | AdaptiveWeightOptions;
  private readonly explain: boolean;
  private readonly sourceIdKey: string | undefined;
  private readonly confidence: false | ConfidenceRerankConfig<M>;

  constructor(opts: QueryRouterOptions<M>) {
    const routeCount = Object.keys(opts.routes).length;
    if (routeCount === 0) throw new Error('QueryRouterRetriever: at least one route required');
    this.routes = opts.routes;
    this.rules = opts.rules ?? [];
    this.perRouteK = opts.perRouteK ?? 20;
    this.defaultK = opts.k ?? 8;
    this.fusion = opts.fusion ?? {};
    this.adaptive =
      opts.adaptive === true ? {} : opts.adaptive === undefined ? false : opts.adaptive;
    this.explain = opts.explain ?? false;
    this.sourceIdKey = opts.sourceIdKey;
    this.confidence =
      opts.confidence === true ? {} : opts.confidence === undefined ? false : opts.confidence;
    this.name = opts.name ?? 'query-router';
  }

  async getRelevantDocuments(input: QueryInput, k?: number): Promise<RetrievedDocument<M>[]> {
    const q = normalizeQuery(input);
    const limit = k ?? q.k ?? this.defaultK;
    const features = extractFeatures(q.text ?? '', q);

    const activeEntries = Object.entries(this.routes)
      .map(([name, route]) => {
        const weight = resolveWeight(features, route, name, this.rules);
        return { name, route, weight };
      })
      .filter((r) => r.weight > 0);

    if (activeEntries.length === 0) return [];

    // If only a single route survives, skip fusion entirely — cheaper and
    // avoids RRF's rank-only assumption on a single-stream input.
    if (activeEntries.length === 1) {
      const { name, route, weight } = activeEntries[0];
      // Collapsing can shrink the list, so over-fetch to still fill `limit` sources.
      const fetchK = this.sourceIdKey ? Math.max(limit, this.perRouteK) : limit;
      const raw = await route.retriever.getRelevantDocuments(q, fetchK);
      const hits = this.collapseBySource(raw).slice(0, limit);
      const rrfK = this.fusion.k ?? 60;
      const out = hits.map((h, i): RetrievedDocument<M> => {
        const hit: RetrievedDocument<M> = { ...h, source: `${this.name}:${name}` };
        if (this.explain) {
          hit.explain = {
            winnerRoute: name,
            fuseWeights: { [name]: weight },
            streams: {
              [name]: { rank: i + 1, score: h.score, contribution: weight / (rrfK + i + 1) },
            },
            features: featureSummary(features),
          };
        }
        return hit;
      });
      return this.confidence === false ? out : this.applyConfidence(out);
    }

    // Fetch every surviving route first, so adaptive weighting can read each
    // stream's score distribution before fusion. Each stream is collapsed to
    // one hit per source first: the vector arm indexes chunks while FTS indexes
    // their parent, and fusing on raw `doc.id` would keep the two apart — no
    // cross-arm agreement bonus, and every chunk ranked below every FTS hit.
    const fetched = await Promise.all(
      activeEntries.map(async ({ name, route, weight }) => {
        const raw = await route.retriever.getRelevantDocuments(q, this.perRouteK);
        const hits: RetrievalHit[] = this.collapseBySource(raw).map((h, i) => ({
          sourceId: this.keyOf(h) ?? `${name}#${i}`,
          score: h.score,
          rank: i + 1,
          metadata: { doc: h.doc },
        }));
        return { name, baseWeight: weight, hits };
      }),
    );

    // Optionally replace the route-rule (base) weight with a
    // score-distribution-adaptive one. `adaptive === false` leaves fusion
    // byte-for-byte identical to before.
    let fuseWeights: Record<string, number> | undefined;
    let adaptiveReasons: RetrievalExplain['reasons'];
    if (this.adaptive !== false) {
      // An arm that returned nothing has no say in this query; letting it keep
      // its share would only misreport the weights of the arms that did fire.
      const live = fetched.filter((f) => f.hits.length > 0);
      const signals: StreamSignal[] = live.map((f) => ({
        name: f.name,
        scores: f.hits.map((h) => h.score),
        hitCount: f.hits.length,
      }));
      const basePreset: Record<string, number> = {};
      for (const f of live) basePreset[f.name] = f.baseWeight;
      const result = adaptiveFuseWeights(signals, basePreset, this.adaptive);
      fuseWeights = result.weights;
      for (const f of fetched) if (f.hits.length === 0) fuseWeights[f.name] = 0;
      if (this.explain) adaptiveReasons = result.reasons;
    }
    const weightOf = (f: (typeof fetched)[number]) =>
      fuseWeights ? fuseWeights[f.name] : f.baseWeight;

    const streamResults = fetched.map((f) => ({
      stream: { name: f.name, weight: weightOf(f), run: async () => f.hits },
      hits: f.hits,
    }));
    const fused = rrfFuse(streamResults, { ...this.fusion, limit });
    const rrfK = this.fusion.k ?? 60;
    const appliedWeights = Object.fromEntries(fetched.map((f) => [f.name, weightOf(f)]));

    const results = fused.map((r) => {
      const bestRoute = pickBestRoute(r.streams);
      // Carry the doc the best-ranking arm matched — the most specific evidence
      // (a chunk when vector won), so `expand` modes keep their meaning.
      const best = r.streams[bestRoute]?.metadata as
        | { doc?: RetrievedDocument<M>['doc'] }
        | undefined;
      const out: RetrievedDocument<M> = {
        doc: best?.doc ?? {
          id: r.sourceId,
          pageContent: '',
          metadata: {} as M,
        },
        score: r.fusedScore,
        source: `${this.name}:${bestRoute}`,
      };
      if (this.explain) {
        const streams: NonNullable<RetrievalExplain['streams']> = {};
        for (const [name, c] of Object.entries(r.streams)) {
          streams[name] = {
            rank: c.rank,
            score: c.score,
            contribution: (appliedWeights[name] ?? 0) / (rrfK + c.rank),
          };
        }
        out.explain = {
          winnerRoute: bestRoute,
          fuseWeights: appliedWeights,
          ...(adaptiveReasons ? { reasons: adaptiveReasons } : {}),
          streams,
          features: featureSummary(features),
        };
      }
      return out;
    });

    return this.confidence === false ? results : this.applyConfidence(results);
  }

  /** Fusion key of a hit: its source (parent) id when `sourceIdKey` is set, else `doc.id`. */
  private keyOf(hit: RetrievedDocument<M>): string | undefined {
    if (this.sourceIdKey) {
      const v = (hit.doc.metadata as Record<string, unknown> | undefined)?.[this.sourceIdKey];
      if (typeof v === 'string' && v.length > 0) return v;
    }
    return hit.doc.id;
  }

  /** Keep the best (first) hit per source; input is already rank-ordered. No-op without `sourceIdKey`. */
  private collapseBySource(hits: RetrievedDocument<M>[]): RetrievedDocument<M>[] {
    if (!this.sourceIdKey) return hits;
    const seen = new Set<string>();
    const out: RetrievedDocument<M>[] = [];
    for (const h of hits) {
      const key = this.keyOf(h);
      if (key !== undefined) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(h);
    }
    return out;
  }

  /**
   * Post-fusion confidence rerank. Resolves each hit's confidence signal
   * metadata-first (via `signalOf`) then batch store-second (via `resolve`),
   * multiplies the fused score by the bounded factor, and re-sorts. Purely
   * multiplicative and bounded, so a hit with no signal is untouched. When
   * `explain` is on, the per-hit factor breakdown is merged into `explain`.
   */
  private async applyConfidence(hits: RetrievedDocument<M>[]): Promise<RetrievedDocument<M>[]> {
    const cfg = this.confidence;
    if (cfg === false || hits.length === 0) return hits;
    const signalOf = cfg.signalOf ?? defaultSignalOf<M>;

    const signals: Array<ConfidenceSignal | undefined> = hits.map((h) => signalOf(h.doc));

    // Store fallback only for hits metadata couldn't resolve.
    if (cfg.resolve) {
      const missingIdx = signals.map((s, i) => (s === undefined ? i : -1)).filter((i) => i >= 0);
      const missingIds = missingIdx.map((i) => this.keyOf(hits[i]) ?? '');
      if (missingIds.some((id) => id !== '')) {
        const resolved = await cfg.resolve(missingIds);
        missingIdx.forEach((idx, j) => {
          if (resolved[j] !== undefined) signals[idx] = resolved[j];
        });
      }
    }

    if (cfg.graphSignal) {
      const keys = hits.map((h) => this.keyOf(h) ?? '');
      const graph = await cfg.graphSignal(keys);
      graph.forEach((g, i) => {
        if (g) signals[i] = { ...(signals[i] ?? {}), graphConflict: g };
      });
    }

    const reranked = hits.map((h, i) => {
      const { factor, reason } = confidenceFactor(signals[i], cfg);
      const out: RetrievedDocument<M> = { ...h, score: h.score * factor };
      if (this.explain)
        out.explain = { ...(h.explain ?? { winnerRoute: h.source }), confidence: reason };
      return out;
    });
    reranked.sort((a, b) => b.score - a.score);
    return reranked;
  }
}

function resolveWeight<M extends Record<string, unknown>>(
  features: QueryFeatures,
  route: Route<M>,
  routeName: string,
  rules: Array<{ target: '*' | string; rule: RouteRule<M> }>,
): number {
  for (const { target, rule } of rules) {
    if (target !== '*' && target !== routeName) continue;
    const w = rule(features, route);
    if (w !== undefined) return Math.max(0, w);
  }
  return route.weight ?? 1.0;
}

function pickBestRoute(streams: Record<string, { rank: number }>): string {
  let best: { name: string; rank: number } | null = null;
  for (const [name, contrib] of Object.entries(streams)) {
    if (!best || contrib.rank < best.rank) best = { name, rank: contrib.rank };
  }
  return best?.name ?? 'unknown';
}

function featureSummary(f: QueryFeatures): NonNullable<RetrievalExplain['features']> {
  return { wordCount: f.wordCount, looksKeyword: f.looksKeyword, looksQuestion: f.looksQuestion };
}

export const ENTITY_TOKEN_RE = /\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)*|[A-Z]{2,}[0-9]*)\b/g;

/**
 * Capitalized tokens that are sentence scaffolding, not named entities. A
 * natural-language question almost always starts with one ("What did I…",
 * "How long…"), so without this filter `ENTITY_TOKEN_RE` reports a bogus
 * entity on nearly every query — which then (a) fires the graph_fts arm with a
 * meaningless term and (b) triggers the entity-boost routing rule, letting
 * graph noise outrank correct BM25 hits. Uses an
 * entity-extraction stop list; shared with the ingest-side extractor
 * so query and index agree on what counts as an entity.
 */
export const ENTITY_STOP_WORDS = new Set([
  'The',
  'This',
  'That',
  'These',
  'Those',
  'What',
  'When',
  'Where',
  'How',
  'Why',
  'Who',
  'Which',
  'Did',
  'Does',
  'Do',
  'Is',
  'Are',
  'Was',
  'Were',
  'Has',
  'Have',
  'Had',
  'Can',
  'Could',
  'Would',
  'Should',
  'Will',
  'May',
  'Might',
  'If',
  'And',
  'But',
  'Or',
  'Not',
  'For',
  'From',
  'With',
  'About',
  'After',
  'Before',
  'Between',
  'Then',
  'There',
  'Here',
  'Also',
  'You',
  'Your',
  'They',
  'Their',
  'It',
  'We',
  'Our',
  'My',
  'He',
  'She',
]);

/**
 * Extract entity-like tokens from text: capitalized / CamelCase / acronym
 * tokens minus the stop words above, plus any double-quoted phrases verbatim.
 * The single source of truth for "what is an entity signal" across routing,
 * graph-query construction, and ingest-side extraction.
 */
export function extractEntityTokens(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/"([^"]+)"/g)) {
    const phrase = m[1].trim();
    if (phrase) out.add(phrase);
  }
  for (const m of text.matchAll(ENTITY_TOKEN_RE)) {
    const tok = m[1];
    if (!ENTITY_STOP_WORDS.has(tok)) out.add(tok);
  }
  return [...out];
}
const QUESTION_STARTERS = [
  'what',
  'why',
  'how',
  'when',
  'where',
  'who',
  'which',
  'can',
  'does',
  'is',
  'are',
];

/** Same CJK span `approxTokenLength` counts as one token per char. */
const CJK_CHAR_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿]/g;
/** Average Chinese word length is ~2 chars, so a CJK run counts as `ceil(chars / 2)` words. */
const CJK_CHARS_PER_WORD = 2;
/** Chinese interrogatives. Chinese questions often carry no `?`, so punctuation alone misses them. */
const ZH_QUESTION_RE =
  /什么|怎么|怎样|如何|为什么|为何|哪里|哪儿|哪个|哪些|是否|能否|可否|有没有|是不是|多少|多久|几个|几次|几天|几点|谁|[吗呢][?？。]?$/;

/**
 * Whitespace word count, except CJK runs: they have no spaces, so splitting on
 * whitespace would count a whole Chinese sentence as one "word" and route every
 * Chinese question as a keyword query.
 */
function countWords(text: string): number {
  if (text.length === 0) return 0;
  const cjkChars = text.match(CJK_CHAR_RE)?.length ?? 0;
  const latin = text.replace(CJK_CHAR_RE, ' ').trim();
  const latinWords = latin.length === 0 ? 0 : latin.split(/\s+/).length;
  return latinWords + Math.ceil(cjkChars / CJK_CHARS_PER_WORD);
}

export function extractFeatures(
  text: string,
  raw: ReturnType<typeof normalizeQuery>,
): QueryFeatures {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const wordCount = countWords(trimmed);
  const charCount = trimmed.length;

  const hasQuestionPunct = /[?？]/.test(trimmed);
  const startsWithQ = QUESTION_STARTERS.some((w) => lower.startsWith(`${w} `));
  const zhQuestion = ZH_QUESTION_RE.test(trimmed);
  const looksQuestion = hasQuestionPunct || zhQuestion || (startsWithQ && wordCount >= 3);

  const hasPunct = /[?.!,;:？。！，；：、]/.test(trimmed);
  const looksKeyword = wordCount > 0 && wordCount <= 4 && !hasPunct && !startsWithQ && !zhQuestion;

  // Stop-word-filtered so question scaffolding ("What", "How", …) never counts
  // as an entity — see ENTITY_STOP_WORDS.
  const entityLikeTokens = extractEntityTokens(trimmed);

  return {
    text: trimmed,
    wordCount,
    charCount,
    looksKeyword,
    looksQuestion,
    entityLikeTokens,
    raw,
  };
}

/** Episodic phrasing — "recently", "last time", "earlier". Zh + En only. */
const EPISODIC_RE = /最近|上次|之前|earlier|last time|recently/i;

export interface LayerAwareRuleOptions {
  /**
   * Multipliers applied to a route's base weight when the query signal
   * matches the route's declared `layer`. Merged over the defaults, so a
   * caller can nudge a single layer without restating the rest.
   */
  weights?: Partial<Record<MemoryLayer, number>>;
}

const DEFAULT_LAYER_WEIGHTS: Record<MemoryLayer, number> = {
  // Short, abstract queries favor the distilled persona / profile layer.
  L2: 2.0,
  // Episodic phrasing favors the episode / summary layer.
  L1: 1.5,
  // Entity-like tokens favor raw evidence where the mention actually lives.
  L0: 1.3,
};

/**
 * Layer-aware routing rule. Boosts a route's weight when the query's shape
 * matches the layer that route surfaces:
 *
 *   - short query (≤3 words)          × L2 route → weight × 2.0
 *   - episodic phrasing (最近/last…)   × L1 route → weight × 1.5
 *   - entity-like tokens present      × L0 route → weight × 1.3
 *
 * Returns `undefined` for any route without a matching signal, so the route
 * falls back to its base weight. This is opt-in: the router only applies it
 * when the caller wires it into `rules`.
 */
export function layerAwareRule<M extends Record<string, unknown> = Record<string, unknown>>(
  opts: LayerAwareRuleOptions = {},
): RouteRule<M> {
  const weights = { ...DEFAULT_LAYER_WEIGHTS, ...opts.weights };
  return (features, route) => {
    const layer = route.layer;
    if (!layer) return undefined;
    const base = route.weight ?? 1.0;
    if (layer === 'L2' && features.wordCount > 0 && features.wordCount <= 3) {
      return base * weights.L2;
    }
    if (layer === 'L1' && EPISODIC_RE.test(features.text)) {
      return base * weights.L1;
    }
    if (layer === 'L0' && features.entityLikeTokens.length > 0) {
      return base * weights.L0;
    }
    return undefined;
  };
}
