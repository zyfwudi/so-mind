export interface RemoteSearchRecord<M extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  content: string;
  metadata: M;
  score?: number;
}

export interface RemoteSearchQueryOptions {
  limit?: number;
  offset?: number;
  /** Opaque server-side filter; passed verbatim to the backend SDK. */
  filter?: unknown;
}

export interface RemoteSearchIndex<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;

  index(records: Array<{ id: string; content: string; metadata: M }>): Promise<void>;
  search(query: string, opts?: RemoteSearchQueryOptions): Promise<RemoteSearchRecord<M>[]>;
  delete(ids: string[]): Promise<void>;
  count?(): Promise<number>;
  close?(): void;
}

export interface ElasticSearchStubOptions {
  node: string;
  index: string;
  apiKey?: string;
}

export function createElasticSearchStub<M extends Record<string, unknown> = Record<string, unknown>>(
  opts: ElasticSearchStubOptions,
): RemoteSearchIndex<M> {
  const unimpl = (op: string) => () => {
    throw new Error(
      `elasticsearch search index is a stub. Install \`@elastic/elasticsearch\` and implement RemoteSearchIndex for the ${op} operation.`,
    );
  };
  return {
    name: `elasticsearch:${opts.index}`,
    index: unimpl('index'),
    search: unimpl('search'),
    delete: unimpl('delete'),
    count: unimpl('count'),
  };
}
