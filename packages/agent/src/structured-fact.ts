import type { DocumentInterface } from '@so-memory/mem';

/**
 * Category of a distilled L1 fact. Drives downstream weighting and, later,
 * persona promotion (a `preference` / `persona` fact is more durable than an
 * `episodic` one). Kept small and closed — extend deliberately.
 */
export type FactType = 'persona' | 'episodic' | 'instruction' | 'work_fact' | 'preference';

/**
 * One structured fact distilled from a batch of L0 evidence. Unlike the old
 * single-blob summary, each fact is an independently-retrievable, drill-downable
 * L1 memory: `content` is the one-sentence claim (indexed for FTS/vector),
 * structured fields ride in metadata, and `sourceIds` point back at the L0 docs.
 */
export interface StructuredFact {
  type: FactType;
  /** One-sentence fact — the retrievable content of the L1 memory. */
  content: string;
  /** When the fact is about (event time, not write time). All optional. */
  activityTime?: { start?: string; end?: string; point?: string };
  /** Lower-layer (L0) doc ids this fact was derived from — for drill-down. */
  sourceIds: string[];
  /** 0..1 importance hint; defaults applied by the caller when absent. */
  salience?: number;
  /** 0..100 score the extractor gave it, kept so the panel can show why it was kept. */
  importance?: number;
}

/** A whole-session recap: what the talk was about, covering what the atomic facts leave out. */
export interface SessionSummary {
  title: string;
  text: string;
}

/** What an extractor returns when it also keeps a running summary of the session. */
export interface FactExtraction {
  facts: StructuredFact[];
  summary?: SessionSummary;
}

/** What `distill` hands the extractor besides the documents. */
export interface FactExtractionContext {
  /** The summary written the last time this session was distilled; the new one revises it. */
  priorSummary?: SessionSummary;
}

/**
 * Fact-extractor callback — the LLM seam that turns a batch of L0 docs into
 * structured L1 facts. Like {@link import('./agent-memory.js').Summarizer} it
 * lives in the agent facade (never the kernel). Absent → `distill` degrades to
 * the deterministic one-fact-per-doc path (`deterministicFacts`).
 */
export type FactExtractor<M extends Record<string, unknown> = Record<string, unknown>> = (
  docs: DocumentInterface<M>[],
  ctx?: FactExtractionContext,
) => Promise<StructuredFact[] | FactExtraction>;

/** Facts-only extractors still work: a bare array is an extraction with no summary. */
export function asExtraction(r: StructuredFact[] | FactExtraction): FactExtraction {
  return Array.isArray(r) ? { facts: r } : r;
}

/**
 * Zero-LLM fallback: one `episodic` fact per source doc, content = its first
 * sentence, pointing back at that doc. Never fabricates, never throws — mirrors
 * `deterministicDistill`'s style but keeps facts separable (one memory each)
 * rather than joining into a single blob.
 */
export function deterministicFacts<M extends Record<string, unknown>>(
  docs: DocumentInterface<M>[],
): StructuredFact[] {
  const firstSentence = (text: string): string => {
    const s = text.trim().split(/(?<=[.。!?！？])\s/)[0] ?? text.trim();
    return s.length > 160 ? `${s.slice(0, 157)}…` : s;
  };
  // A captured conversation is `[user] … [tool] … [assistant] …`, and a session is one
  // record that grows. Its fact is what the person asked, not the transcript markup, and a
  // record is one thing however many turns it holds. Any other document keeps its first
  // sentence, as before.
  const gist = (text: string): string => (ROLE_MARK.test(text.trim()) ? sessionGist(text) : firstSentence(text));
  return docs
    .filter((d) => d.id && d.pageContent.trim())
    .map((d) => ({
      type: 'episodic' as const,
      content: gist(d.pageContent) || firstSentence(d.pageContent),
      sourceIds: [d.id as string],
      salience: 0.3,
    }));
}

/** `[Image: source: /path.png]` as the host writes it next to a pasted picture. */
const IMAGE_REF_G = /\[Image: source: [^\]\n]+\]/g;
const ROLE_MARK = /^\[(user|assistant|tool|system)\] /m;

/**
 * One line that says what a session was about, for the zero-LLM path: the first
 * sentence of each thing the person asked, in order, joined with "; ". Picture paths and
 * `[Image #n]` placeholders are not words and are dropped; a prompt left empty is skipped.
 * Text with no `[user]` markers (an older plain capture) is its own first sentence.
 *
 * Coarse on purpose: it names the asks, it does not understand them. A model replaces it.
 */
export function sessionGist(text: string, max = 240): string {
  const first = (t: string): string => {
    const s = t.replace(IMAGE_REF_G, ' ').replace(/\[Image #\d+\]/g, ' ').replace(/\s+/g, ' ').trim();
    const one = s.split(/(?<=[.。!?！？])\s/)[0] ?? s;
    return one.length > 80 ? `${one.slice(0, 79)}…` : one;
  };
  const body = text.trim();
  const asks: string[] = [];
  if (ROLE_MARK.test(body)) {
    const parts = body.split(/^\[(user|assistant|tool|system)\] /m);
    // split() with a capture group alternates: text, role, text, role, ...
    for (let i = 1; i + 1 < parts.length; i += 2) {
      if (parts[i] !== 'user') continue;
      const ask = first(parts[i + 1] ?? '');
      if (ask && !asks.includes(ask)) asks.push(ask);
    }
  } else {
    const ask = first(body);
    if (ask) asks.push(ask);
  }
  // No readable ask (the prompt was not captured, or was only a picture): say what was
  // answered or done instead, without the transcript markers.
  if (asks.length === 0 && ROLE_MARK.test(body)) {
    const parts = body.split(/^\[(user|assistant|tool|system)\] /m);
    for (let i = 1; i + 1 < parts.length; i += 2) {
      if (parts[i] !== 'assistant') continue;
      const said = first(parts[i + 1] ?? '');
      if (said) {
        asks.push(said);
        break;
      }
    }
  }
  const joined = asks.join('; ');
  return joined.length > max ? `${joined.slice(0, max - 1)}…` : joined;
}
