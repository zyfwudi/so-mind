import { recall, type LessonStore } from '../../lesson';
import type { RetrievalHit, RetrievalStream } from '../types';

export interface LessonRecallStreamOptions {
  name?: string;
  weight?: number;
  limit?: number;
  minConfidence?: number;
}

export function lessonRecallStream(
  store: LessonStore,
  options: LessonRecallStreamOptions = {},
): RetrievalStream {
  return {
    name: options.name ?? 'lesson_recall',
    weight: options.weight,
    async run(query) {
      if (!query.text || !query.text.trim()) return [];
      const r = await recall(store, {
        query: query.text,
        project: query.project,
        minConfidence: options.minConfidence,
        limit: options.limit ?? 40,
      });
      const hits: RetrievalHit[] = r.map((x, idx) => ({
        sourceId: x.lesson.id,
        score: x.score,
        rank: idx + 1,
        metadata: { lesson: x.lesson },
      }));
      return hits;
    },
  };
}
