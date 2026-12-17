import type { DocumentInterface } from '@so-memory/mem';
import { CHAT_TASK_MAX_TOKENS } from './chat/settings.js';
import type { ChatModel } from './chat/types.js';
import type {
  PersonaSummarizer,
  PersonaSummarizerInput,
  ProjectSummarizer,
} from './agent-memory.js';
import { parseJsonArray } from './distill/json.js';
import {
  FACT_INPUT_MAX_CHARS,
  LESSON_MAX_PER_RUN,
  LESSON_MIN_CONFIDENCE,
} from './distill/policy.js';
import { untrusted } from './distill/prompt.js';
import { PERSONA_SYSTEM, PROJECT_SYSTEM, REFLECTION_SYSTEM } from './distill/prompts.js';

// Fact extraction moved to `distill/facts.ts`; re-exported so existing imports keep working.
export { FactExtractionError, makeFactExtractor } from './distill/facts.js';

/**
 * One cross-session lesson reflected out of a batch of L1 facts. `content` is
 * the durable takeaway; `sourceIds` point back at the L1 facts it generalises.
 */
export interface ReflectedLesson {
  content: string;
  sourceIds: string[];
  /** Short name of the situation the lesson applies to. */
  title?: string;
  /** 0-100 as the model scored it; absent when it gave none. */
  confidence?: number;
}

/**
 * Reflection-extractor callback (P2 consolidate). Reads new L1 facts and returns
 * cross-session lessons worth persisting. Absent → consolidate skips reflection
 * (it never fabricates lessons from a deterministic path).
 */
export type ReflectionExtractor<M extends Record<string, unknown> = Record<string, unknown>> = (
  docs: DocumentInterface<M>[],
) => Promise<ReflectedLesson[]>;

/** L1 facts are short; the cap only guards against one oversized document. */
function joinDocs<M extends Record<string, unknown>>(docs: DocumentInterface<M>[]): string {
  return untrusted(
    docs
      .map((d, i) => `[${i}] (id=${d.id ?? ''}) ${d.pageContent.slice(0, FACT_INPUT_MAX_CHARS)}`)
      .join('\n'),
  );
}

/**
 * Build a {@link PersonaSummarizer} from a chat model. On failure it throws so
 * the caller's existing fallback chain (persona → summarizer → deterministic)
 * takes over — mirroring how a missing seam degrades.
 */
export function makePersonaSummarizer<M extends Record<string, unknown> = Record<string, unknown>>(
  chat: ChatModel,
): PersonaSummarizer<M> {
  return async (input: PersonaSummarizerInput<M>) => {
    const sourceIds = input.l1Docs.map((d) => d.id).filter((v): v is string => !!v);
    const userBody = [
      input.priorPersona ? `Prior profile:\n${untrusted(input.priorPersona)}` : 'No prior profile.',
      '',
      `New facts:\n${joinDocs(input.l1Docs)}`,
    ].join('\n');
    const content = await chat.complete(
      [
        { role: 'system', content: PERSONA_SYSTEM },
        { role: 'user', content: userBody },
      ],
      { temperature: 0.2, maxTokens: CHAT_TASK_MAX_TOKENS.persona },
    );
    return { content: content.trim(), sourceIds };
  };
}

/**
 * Build a {@link ProjectSummarizer} from a chat model. Instruction files come from a repository
 * the user may not control, so they are fenced as untrusted data like conversation text.
 * A failure propagates: the caller shows it instead of storing an empty description.
 */
export function makeProjectSummarizer(chat: ChatModel): ProjectSummarizer {
  return async (input) => {
    const files = input.docs.map((d) => `# ${d.name}\n${d.content}`).join('\n\n');
    const userBody = [
      input.prior ? `Prior description:\n${untrusted(input.prior)}` : 'No prior description.',
      '',
      files ? `Instruction files:\n${untrusted(files)}` : 'No instruction files.',
      '',
      input.facts.length > 0
        ? `Facts from past sessions:\n${untrusted(input.facts.map((f, i) => `[${i}] ${f}`).join('\n'))}`
        : 'No facts from past sessions.',
    ].join('\n');
    const content = await chat.complete(
      [
        { role: 'system', content: PROJECT_SYSTEM },
        { role: 'user', content: userBody },
      ],
      { temperature: 0.2, maxTokens: CHAT_TASK_MAX_TOKENS.project },
    );
    return content.trim();
  };
}

/**
 * Build a {@link ReflectionExtractor} from a chat model (P2). A model or parse failure
 * throws, so consolidate keeps its cursor and reads the same facts again; `[]` means the
 * model answered and found nothing worth keeping.
 */
export function makeReflectionExtractor<
  M extends Record<string, unknown> = Record<string, unknown>,
>(chat: ChatModel): ReflectionExtractor<M> {
  return async (docs) => {
    if (docs.length === 0) return [];
    const ids = new Set(docs.map((d) => d.id).filter((v): v is string => !!v));
    const reply = await chat.complete(
      [
        { role: 'system', content: REFLECTION_SYSTEM },
        { role: 'user', content: joinDocs(docs) },
      ],
      { temperature: 0.2, maxTokens: CHAT_TASK_MAX_TOKENS.reflection },
    );
    const raw = parseJsonArray(reply);
    const lessons: ReflectedLesson[] = [];
    for (const el of raw) {
      if (typeof el !== 'object' || el === null) continue;
      const o = el as Record<string, unknown>;
      const content = typeof o.content === 'string' ? o.content.trim() : '';
      if (!content) continue;
      const claimed = Array.isArray(o.sourceIds)
        ? o.sourceIds.filter((s): s is string => typeof s === 'string' && ids.has(s))
        : [];
      // A score below the line is dropped; no score is not a low score (same rule as facts).
      const confidence =
        typeof o.confidence === 'number' && Number.isFinite(o.confidence)
          ? Math.min(100, Math.max(0, o.confidence))
          : undefined;
      if (confidence !== undefined && confidence < LESSON_MIN_CONFIDENCE) continue;
      const title = typeof o.title === 'string' ? o.title.trim() : '';
      lessons.push({
        content,
        // Citing nothing real falls back to the whole batch, which drill-down still resolves.
        sourceIds: claimed.length > 0 ? claimed : Array.from(ids),
        ...(title ? { title } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
      });
    }
    lessons.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
    return lessons.slice(0, LESSON_MAX_PER_RUN);
  };
}
