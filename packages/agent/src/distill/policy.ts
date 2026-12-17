import type { FactType } from '../structured-fact.js';

/**
 * What distillation keeps. These numbers are the whole policy: the fact prompt quotes
 * them, and the code enforces them again, because a model's own scoring is a hint and
 * not a guarantee.
 */

/** A fact scoring below its type's line is dropped. The lines follow how long each kind stays true. */
export const FACT_DROP_LINE: Readonly<Record<FactType, number>> = {
  persona: 50,
  preference: 50,
  episodic: 60,
  instruction: 70,
  work_fact: 70,
};

/** Excerpt size per model call, in estimated tokens. Long sessions are cut at turn boundaries. */
export const FACT_BATCH_TOKENS = 5000;
/** Most facts one call may return, best first. Beyond this the list is padding. */
export const FACT_MAX_PER_BATCH = 8;
/** Most facts one session keeps after its batches are merged. A longer session does not mean more to remember. */
export const FACT_MAX_PER_SESSION = 12;
/** Tries per batch before the whole extraction counts as failed. */
export const FACT_BATCH_ATTEMPTS = 2;

/** Longest session summary kept. It covers the whole session, so it is the one place a long talk is not cut down. */
export const SUMMARY_MAX_CHARS = 1200;
/** Longest title for a session summary. */
export const SUMMARY_TITLE_MAX_CHARS = 40;
/** The facts of one session handed to the entity prompt in one call. */
export const ENTITY_INPUT_MAX_CHARS = 4000;

/** Cap on L1 text fed to the persona and reflection prompts, which take short facts. */
export const FACT_INPUT_MAX_CHARS = 2000;

/** Longest personal profile. It is injected into every session, so it stays short. */
export const PERSONA_MAX_CHARS = 1500;
/** A project's generated description is cut to this; it is injected whole at each session start. */
export const PROJECT_MAX_CHARS = 1200;
/** How many of a project's work facts feed one generated description. */
export const PROJECT_FACTS_MAX = 60;
/** Fact types that describe the person. The profile is built from these only; project facts and events are not about the person. */
export const PERSONA_FACT_TYPES: ReadonlySet<string> = new Set([
  'persona',
  'preference',
  'instruction',
]);
/** Most personal facts one full profile rebuild reads, newest first. */
export const PERSONA_INPUT_MAX_FACTS = 80;
/** A lesson below this model confidence is dropped. */
export const LESSON_MIN_CONFIDENCE = 60;
/** Most lessons one reflection run may keep. */
export const LESSON_MAX_PER_RUN = 5;
/** Most L1 facts one reflection run reads, oldest first; the rest wait for the next run. */
export const LESSON_INPUT_MAX_FACTS = 60;

/** The cut-offs as prose, so the prompt cannot drift from {@link FACT_DROP_LINE}. */
export function dropLineText(): string {
  return (Object.entries(FACT_DROP_LINE) as Array<[FactType, number]>)
    .map(([type, line]) => `${type} ${line}`)
    .join(', ');
}

/**
 * Importance on 0..100. Reads `importance` (0..100), else the older `salience` (0..1).
 * `undefined` when the model gave neither, which keeps the fact: no score is not a low score.
 */
export function importanceOf(o: { importance?: unknown; salience?: unknown }): number | undefined {
  const { importance, salience } = o;
  if (typeof importance === 'number' && Number.isFinite(importance)) {
    return Math.min(100, Math.max(0, importance));
  }
  if (typeof salience === 'number' && salience >= 0 && salience <= 1) return salience * 100;
  return undefined;
}

export function keepFact(type: FactType, importance: number | undefined): boolean {
  return importance === undefined || importance >= FACT_DROP_LINE[type];
}
