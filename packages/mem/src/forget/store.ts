import type { Store } from '../shared';
import type { ForgettableMemory } from './types';
import { InMemoryStore } from '../shared';

export type ForgetStore<T extends ForgettableMemory = ForgettableMemory> = Store<T>;

export class InMemoryForgetStore<T extends ForgettableMemory = ForgettableMemory>
  extends InMemoryStore<T>
  implements ForgetStore<T> {}
