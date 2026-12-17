import { type DocumentInterface, TurnAwareSplitter, approxTokenLength } from '@so-memory/mem';
import { CHAT_TASK_MAX_TOKENS } from '../chat/settings.js';
import { ChatTruncatedError, type ChatModel } from '../chat/types.js';
import type {
  FactExtraction,
  FactExtractionContext,
  FactExtractor,
  FactType,
  SessionSummary,
  StructuredFact,
} from '../structured-fact.js';
import { parseFactReply } from './json.js';
import {
  FACT_BATCH_ATTEMPTS,
  FACT_BATCH_TOKENS,
  FACT_MAX_PER_BATCH,
  FACT_MAX_PER_SESSION,
  SUMMARY_MAX_CHARS,
  SUMMARY_TITLE_MAX_CHARS,
  importanceOf,
  keepFact,
} from './policy.js';
import { FACT_SYSTEM } from './prompts.js';
import { untrusted } from './prompt.js';

const VALID_FACT_TYPES = new Set<FactType>([
  'persona',
  'episodic',
  'instruction',
  'work_fact',
  'preference',
]);

/** One slice of a source document, small enough to share a model call with others. */
interface Block {
  id: string;
  text: string;
  tokens: number;
}

/** Pack blocks, in order, into batches that stay under `limit` tokens (a block over it stands alone). */
function pack(blocks: Block[], limit: number): Block[][] {
  const batches: Block[][] = [];
  let cur: Block[] = [];
  let used = 0;
  for (const b of blocks) {
    if (cur.length > 0 && used + b.tokens > limit) {
      batches.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(b);
    used += b.tokens;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

/**
 * Cut every document at turn boundaries into blocks under the batch size, then pack
 * blocks into batches. A document is never truncated: a long session becomes several
 * calls instead of losing its tail.
 */
async function toBatches<M extends Record<string, unknown>>(
  docs: DocumentInterface<M>[],
): Promise<Block[][]> {
  const splitter = new TurnAwareSplitter({ chunkTokens: FACT_BATCH_TOKENS });
  const blocks: Block[] = [];
  for (const d of docs) {
    if (!d.id) continue;
    for (const text of await splitter.splitText(d.pageContent)) {
      blocks.push({ id: d.id, text, tokens: approxTokenLength(text) });
    }
  }
  return pack(blocks, FACT_BATCH_TOKENS);
}

/** A batch this small is not cut further: below it the pieces stop being readable on their own. */
const MIN_SPLIT_TOKENS = 400;

/**
 * The same text as two or more smaller batches, cut at turn boundaries again. Empty when the
 * batch is already too small to cut, so the caller can stop instead of splitting forever.
 */
async function halve(batch: Block[]): Promise<Block[][]> {
  const total = batch.reduce((n, b) => n + b.tokens, 0);
  if (total <= MIN_SPLIT_TOKENS) return [];
  const limit = Math.max(MIN_SPLIT_TOKENS, Math.ceil(total / 2));
  const splitter = new TurnAwareSplitter({ chunkTokens: limit });
  const blocks: Block[] = [];
  for (const b of batch) {
    for (const text of await splitter.splitText(b.text)) {
      blocks.push({ id: b.id, text, tokens: approxTokenLength(text) });
    }
  }
  return pack(blocks, limit);
}

/** The excerpt, preceded by the summary so far when there is one. Both are data, so both are wrapped. */
const renderBatch = (batch: Block[], prior: SessionSummary | undefined): string =>
  [
    prior?.text
      ? `Summary so far (title: ${prior.title || 'none'}):\n${untrusted(prior.text)}\n`
      : '',
    `Excerpt:\n${untrusted(batch.map((b, i) => `[${i}] (id=${b.id}) ${b.text}`).join('\n'))}`,
  ]
    .filter(Boolean)
    .join('\n');

/** A fact with the score it was kept at, so batches can be ranked against each other. */
interface ScoredFact {
  fact: StructuredFact;
  importance: number;
}
/** One model reply: the facts it kept and the session summary as it now stands. */
interface ExtractedBatch {
  facts: ScoredFact[];
  summary?: SessionSummary;
}

/** Facts from one batch, already filtered and capped. Throws on transport or parse failure. */
async function extractBatch(
  chat: ChatModel,
  batch: Block[],
  prior: SessionSummary | undefined,
  maxTokens: number,
): Promise<ExtractedBatch> {
  const ids = new Set(batch.map((b) => b.id));
  const reply = await chat.complete(
    [
      { role: 'system', content: FACT_SYSTEM },
      { role: 'user', content: renderBatch(batch, prior) },
    ],
    // A reply cut off mid-JSON is not usable, and a thinking model spends part of the limit on
    // reasoning the reply never shows, so a cut-off is an error here and not a short answer.
    { temperature: 0, maxTokens, failOnTruncate: true },
  );
  const obj = parseFactReply(reply);
  const kept: ScoredFact[] = [];
  for (const el of Array.isArray(obj.facts) ? obj.facts : []) {
    if (typeof el !== 'object' || el === null) continue;
    const o = el as Record<string, unknown>;
    const content = typeof o.content === 'string' ? o.content.trim() : '';
    if (!content) continue;
    const type: FactType = VALID_FACT_TYPES.has(o.type as FactType)
      ? (o.type as FactType)
      : 'episodic';
    const importance = importanceOf(o);
    // The model's own score is a hint; the line is enforced here.
    if (!keepFact(type, importance)) continue;
    // Keep only ids that exist in this batch; with none valid, point at all of them so drill-down works.
    const claimed = Array.isArray(o.sourceIds)
      ? o.sourceIds.filter((s): s is string => typeof s === 'string' && ids.has(s))
      : [];
    const salience =
      typeof o.salience === 'number' && o.salience >= 0 && o.salience <= 1
        ? o.salience
        : importance !== undefined
          ? Math.round(importance) / 100
          : undefined;
    kept.push({
      // An unscored fact ranks as important enough to keep, as `keepFact` treats it.
      importance: importance ?? 100,
      fact: {
        type,
        content,
        sourceIds: claimed.length > 0 ? claimed : Array.from(ids),
        ...(salience !== undefined ? { salience } : {}),
        ...(importance !== undefined ? { importance: Math.round(importance) } : {}),
      },
    });
  }
  // The prompt asks for best first, so the cap keeps the head. Re-sorting by score would put
  // unscored facts ahead of scored ones.
  return { facts: kept.slice(0, FACT_MAX_PER_BATCH), ...readSummary(obj) };
}

/** The summary a reply carries, trimmed to its limits. No summary text means none, not an empty one. */
function readSummary(obj: Record<string, unknown>): { summary?: SessionSummary } {
  const text =
    typeof obj.summary === 'string' ? obj.summary.trim().slice(0, SUMMARY_MAX_CHARS) : '';
  if (!text) return {};
  const title =
    typeof obj.title === 'string' ? obj.title.trim().slice(0, SUMMARY_TITLE_MAX_CHARS) : '';
  return { summary: { title, text } };
}

const sameFact = (text: string): string => text.toLowerCase().replace(/\s+/g, '');

/**
 * The model could not be reached or answered with something unreadable. Distinct from "no facts":
 * an empty list is a valid answer and is kept; this one must not be stored as distilled.
 */
export class FactExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactExtractionError';
  }
}

/**
 * One batch, tried up to {@link FACT_BATCH_ATTEMPTS} times: the gateway drops a request now and
 * then, and a re-ask is cheap.
 *
 * A reply cut off at the token limit is different. Asking again with the same input would be cut
 * off at the same place (temperature 0), and the limit is the user's cost setting, so it is not
 * raised. A thinking model spends part of the limit on reasoning that grows with the input, so
 * the batch is split in two and each piece is extracted on its own, the second continuing from
 * the first one's summary.
 */
async function extractWithRetry(
  chat: ChatModel,
  batch: Block[],
  prior: SessionSummary | undefined,
): Promise<ExtractedBatch> {
  let last: unknown;
  for (let attempt = 0; attempt < FACT_BATCH_ATTEMPTS; attempt++) {
    try {
      return await extractBatch(chat, batch, prior, CHAT_TASK_MAX_TOKENS.facts);
    } catch (err) {
      last = err;
      if (err instanceof ChatTruncatedError) break;
    }
  }
  if (last instanceof ChatTruncatedError) {
    const parts = await halve(batch);
    if (parts.length >= 2) {
      const facts: ScoredFact[] = [];
      let summary = prior;
      for (const part of parts) {
        const got = await extractWithRetry(chat, part, summary);
        facts.push(...got.facts);
        if (got.summary) summary = got.summary;
      }
      return { facts, ...(summary ? { summary } : {}) };
    }
  }
  throw new FactExtractionError(last instanceof Error ? last.message : String(last));
}

/**
 * Build a {@link FactExtractor} from a chat model. Each batch is tried twice; if one still
 * fails the call throws {@link FactExtractionError}, so the session stays undistilled and the
 * next run retries it. An empty fact list is a real answer ("nothing worth keeping") and is
 * returned as is. After the batches are merged the session keeps its best
 * {@link FACT_MAX_PER_SESSION} facts.
 *
 * The same calls also keep a running summary: each batch revises the summary so far, so the
 * last one covers the whole session, and a later run starts from the one stored last time.
 * That is why the summary costs no extra call, and why it is not cut down like the fact list.
 */
export function makeFactExtractor<M extends Record<string, unknown> = Record<string, unknown>>(
  chat: ChatModel,
): FactExtractor<M> {
  return async (docs, ctx?: FactExtractionContext): Promise<FactExtraction> => {
    if (docs.length === 0) return { facts: [] };
    const merged = new Map<string, ScoredFact>();
    let summary = ctx?.priorSummary;
    for (const batch of await toBatches(docs)) {
      const got = await extractWithRetry(chat, batch, summary);
      if (got.summary) summary = got.summary;
      for (const s of got.facts) {
        // The same point can turn up in two batches of one long session.
        const key = sameFact(s.fact.content);
        const prior = merged.get(key);
        if (!prior) {
          merged.set(key, s);
        } else {
          prior.fact.sourceIds = [...new Set([...prior.fact.sourceIds, ...s.fact.sourceIds])];
          prior.importance = Math.max(prior.importance, s.importance);
        }
      }
    }
    const all = [...merged.values()];
    // Under the cap the order the model gave stands. Past it, the best by score stay, and equal
    // scores keep the order they were found in (the sort is stable).
    const kept =
      all.length <= FACT_MAX_PER_SESSION
        ? all
        : [...all].sort((a, b) => b.importance - a.importance).slice(0, FACT_MAX_PER_SESSION);
    return { facts: kept.map((s) => s.fact), ...(summary ? { summary } : {}) };
  };
}
