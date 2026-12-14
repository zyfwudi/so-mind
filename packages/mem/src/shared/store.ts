export interface Deletable {
  id: string;
  deleted?: boolean;
  deletedAt?: string;
}

export interface Store<T extends Deletable> {
  list(): Promise<T[]>;
  get(id: string): Promise<T | null>;
  set(id: string, value: T): Promise<void>;
  delete(id: string): Promise<void>;
  setMany(items: Array<[string, T]>): Promise<void>;
  deleteMany(ids: string[]): Promise<void>;
}

export class InMemoryStore<T extends Deletable> implements Store<T> {
  private map = new Map<string, T>();

  async list(): Promise<T[]> {
    return Array.from(this.map.values());
  }
  async get(id: string): Promise<T | null> {
    return this.map.get(id) ?? null;
  }
  async set(id: string, value: T): Promise<void> {
    this.map.set(id, value);
  }
  async delete(id: string): Promise<void> {
    this.map.delete(id);
  }
  async setMany(items: Array<[string, T]>): Promise<void> {
    for (const [k, v] of items) this.map.set(k, v);
  }
  async deleteMany(ids: string[]): Promise<void> {
    for (const id of ids) this.map.delete(id);
  }
}
