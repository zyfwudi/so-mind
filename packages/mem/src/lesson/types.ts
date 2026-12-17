import type { Store } from '../shared';
export type LessonSource = 'crystal' | 'manual' | 'consolidation';
export interface Lesson {
  id: string;
  content: string;
  context?: string;
  confidence: number;
  reinforcements: number;
  source: LessonSource;
  sourceIds: string[];
  project?: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastReinforcedAt?: string;
  lastDecayedAt?: string;
  decayRate: number;
  deleted?: boolean;
  deletedAt?: string;

  ownerUserId?: string;
  ownerAgentId?: string;
  visibility?: string;
  scopeTags?: string[];
}

export type LessonStore = Store<Lesson>;
export interface LessonSaveInput {
  content: string;
  context?: string;
  confidence?: number;
  project?: string;
  tags?: string[];
  source?: LessonSource;
  sourceIds?: string[];
  ownerUserId?: string;
  ownerAgentId?: string;
  visibility?: string;
  scopeTags?: string[];
}
export interface LessonRecallInput {
  query: string;
  project?: string;
  minConfidence?: number;
  limit?: number;
}
export interface LessonScoredResult {
  lesson: Lesson;
  score: number;
}

export interface DecaySweepResult {
  decayed: number;
  softDeleted: number;
  total: number;
}
