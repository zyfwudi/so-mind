import { recordAudit, sha256Fingerprint } from '../shared';
import type {
  DecaySweepResult,
  Lesson,
  LessonRecallInput,
  LessonSaveInput,
  LessonScoredResult,
  LessonStore,
} from './types';

const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;
const CONFIDENCE_FLOOR = 0.05;
const DEFAULT_DECAY_RATE = 0.05;

export function fingerprint(content: string): string {
  return sha256Fingerprint(content, 'lsn_');
}

/** Owner namespace for a private lesson's fingerprint; undefined for shared/untagged. */
function ownerKeyOf(o: { ownerUserId?: string; ownerAgentId?: string }): string | undefined {
  return o.ownerUserId ?? o.ownerAgentId;
}

/**
 * Fingerprint split by visibility. A private lesson hashes `ownerKey + content`,
 * so two owners saving the same sentence get two lessons instead of one agent
 * silently reinforcing the other's private one. Shared / untagged lessons keep
 * the plain content hash, so existing ids and cross-agent dedup are unchanged.
 */
export function lessonId(content: string, o: LessonOwnership = {}): string {
  const owner = ownerKeyOf(o);
  return o.visibility === 'private' && owner
    ? sha256Fingerprint(`${owner}\u0000${content}`, 'lsn_')
    : fingerprint(content);
}

export interface LessonOwnership {
  ownerUserId?: string;
  ownerAgentId?: string;
  visibility?: string;
}

function reinforce(lesson: Lesson): void {
  const now = new Date().toISOString();
  lesson.reinforcements++;
  lesson.confidence = Math.min(1.0, lesson.confidence + 0.1 * (1 - lesson.confidence));
  lesson.lastReinforcedAt = now;
  lesson.updatedAt = now;
}

export async function save(
  store: LessonStore,
  input: LessonSaveInput,
  /**
   * Decides whether the caller may reinforce an existing lesson it collided
   * with. A shared fingerprint can land on someone else's lesson; when this says
   * no, the lesson is written under the caller's own private id instead.
   */
  canTouch?: (existing: Lesson) => boolean,
): Promise<Lesson> {
  let id = lessonId(input.content, input);
  let existing = await store.get(id);
  if (existing && !existing.deleted && canTouch && !canTouch(existing)) {
    id = sha256Fingerprint(`${ownerKeyOf(input) ?? ''}\u0000${input.content}`, 'lsn_');
    existing = await store.get(id);
  }

  if (existing && !existing.deleted) {
    reinforce(existing);
    if (input.context && !existing.context) {
      existing.context = input.context;
    }
    await store.set(id, existing);
    recordAudit('lesson_strengthen', id, 'system', {
      confidence: existing.confidence,
      reinforcements: existing.reinforcements,
    });
    return existing;
  }

  const now = new Date().toISOString();
  const lesson: Lesson = {
    id,
    content: input.content.trim(),
    context: input.context,
    confidence: input.confidence ?? 0.5,
    reinforcements: 0,
    source: input.source ?? 'manual',
    sourceIds: input.sourceIds ?? [],
    project: input.project,
    tags: input.tags ?? [],
    createdAt: now,
    updatedAt: now,
    decayRate: DEFAULT_DECAY_RATE,
    ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
    ...(input.ownerAgentId !== undefined ? { ownerAgentId: input.ownerAgentId } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.scopeTags && input.scopeTags.length > 0 ? { scopeTags: input.scopeTags } : {}),
  };

  await store.set(id, lesson);
  recordAudit('lesson_save', id, 'system', { confidence: lesson.confidence });
  return lesson;
}

export async function strengthen(store: LessonStore, lessonId: string): Promise<Lesson | null> {
  const lesson = await store.get(lessonId);
  if (!lesson || lesson.deleted) return null;
  reinforce(lesson);
  await store.set(lessonId, lesson);
  recordAudit('lesson_strengthen', lessonId, 'system', {
    confidence: lesson.confidence,
    reinforcements: lesson.reinforcements,
  });
  return lesson;
}

export async function recall(
  store: LessonStore,
  input: LessonRecallInput,
  /** Read gate applied BEFORE scoring/limit, so a denied lesson never costs a slot. */
  canRead?: (lesson: Lesson) => boolean,
): Promise<LessonScoredResult[]> {
  const { query, project, minConfidence = 0.1, limit = 10 } = input;
  const all = await store.list();
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  if (terms.length === 0) return [];

  const now = Date.now();
  const results: LessonScoredResult[] = [];

  for (const lesson of all) {
    if (lesson.deleted) continue;
    if (canRead && !canRead(lesson)) continue;
    if (lesson.confidence < minConfidence) continue;
    if (project && lesson.project !== project) continue;

    const haystack = [lesson.content, lesson.context ?? '', ...lesson.tags].join(' ').toLowerCase();
    const matchCount = terms.filter((t) => haystack.includes(t)).length;
    if (matchCount === 0) continue;

    const relevance = matchCount / terms.length;
    const baseline = lesson.lastReinforcedAt || lesson.createdAt;
    const daysSince = (now - new Date(baseline).getTime()) / (24 * 60 * 60 * 1000);
    const recencyBoost = 1 / (1 + daysSince * 0.01);
    const score = Math.round(lesson.confidence * relevance * recencyBoost * 1000) / 1000;

    results.push({ lesson, score });
  }

  results.sort((a, b) => b.score - a.score);
  recordAudit('lesson_recall', query, 'system', { resultCount: results.length });
  return results.slice(0, limit);
}

export async function decaySweep(store: LessonStore, now = Date.now()): Promise<DecaySweepResult> {
  const all = await store.list();
  let decayed = 0;
  let softDeleted = 0;
  const dirty: Array<[string, Lesson]> = [];

  for (const lesson of all) {
    if (lesson.deleted) continue;

    const baseline = lesson.lastDecayedAt || lesson.lastReinforcedAt || lesson.createdAt;
    const weeksSince = (now - new Date(baseline).getTime()) / MS_PER_WEEK;
    if (weeksSince < 1) continue;

    const before = lesson.confidence;
    const decay = lesson.decayRate * weeksSince;
    const newConf = Math.max(CONFIDENCE_FLOOR, lesson.confidence - decay);
    lesson.confidence = Math.round(newConf * 1000) / 1000;
    lesson.lastDecayedAt = new Date(now).toISOString();
    lesson.updatedAt = lesson.lastDecayedAt;
    decayed++;

    if (lesson.confidence <= 0.1 && lesson.reinforcements === 0) {
      lesson.deleted = true;
      lesson.deletedAt = lesson.lastDecayedAt;
      softDeleted++;
      recordAudit('lesson_soft_delete', lesson.id, 'system', {
        before,
        after: lesson.confidence,
        reason: 'decay-sweep',
      });
    } else {
      recordAudit('lesson_decay', lesson.id, 'system', {
        before,
        after: lesson.confidence,
      });
    }

    dirty.push([lesson.id, lesson]);
  }

  if (dirty.length > 0) {
    await store.setMany(dirty);
  }

  return { decayed, softDeleted, total: all.length };
}
