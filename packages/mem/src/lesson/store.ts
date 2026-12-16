import { InMemoryStore } from '../shared';
import type { Lesson, LessonStore } from './types';

export class InMemoryLessonStore
  extends InMemoryStore<Lesson>
  implements LessonStore {}
