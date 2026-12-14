export interface FieldDef {
  name: string;
  weight: number;
  tokenize?: boolean;
}
export interface IndexSchema<T> {
  name: string;
  fields: FieldDef[];
  getId: (doc: T) => string;
  getField: (doc: T, field: string) => string;
}
export type FilterOp = '=' | '!=' | 'in' | 'range';
export interface FilterClause {
  field: string;
  op: FilterOp;
  value: string | string[] | { min?: string; max?: string };
}
export interface SearchOptions {
  query: string;
  limit?: number;
  offset?: number;
  filters?: FilterClause[];
  highlight?: boolean;
  fuzzy?: boolean;
  boostRecent?: number;
  defaultOp?: 'AND' | 'OR';
  principals?: readonly string[];
}
export interface SearchResult<T> {
  id: string;
  doc: T;
  score: number;
  highlights?: Record<string, string>;
}
export interface SearchIndex<T> {
  add(doc: T): void | Promise<void>;
  addMany(docs: T[]): void | Promise<void>;
  remove(id: string): void | Promise<void>;
  update(doc: T): void | Promise<void>;
  search(options: SearchOptions): SearchResult<T>[] | Promise<SearchResult<T>[]>;
  suggest(prefix: string, limit?: number): string[] | Promise<string[]>;
  didYouMean(query: string): string | null | Promise<string | null>;
  count(): number | Promise<number>;
  close(): void | Promise<void>;
}
