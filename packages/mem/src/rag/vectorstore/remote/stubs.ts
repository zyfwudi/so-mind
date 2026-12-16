import type { RemoteVectorStore } from './types.js';
export interface TcvdbStubOptions {
  endpoint: string;
  apiKey: string;
  database: string;
  collection: string;
  dimensions: number;
}
export function createTcvdbStub<M extends Record<string, unknown> = Record<string, unknown>>(
  _opts: TcvdbStubOptions,
): RemoteVectorStore<M> {
  return makeStub<M>('tcvdb', _opts.dimensions, '@tencent-cloud/tcvectordb');
}
export interface PineconeStubOptions {
  apiKey: string;
  indexName: string;
  dimensions: number;
  namespace?: string;
}
export function createPineconeStub<M extends Record<string, unknown> = Record<string, unknown>>(
  _opts: PineconeStubOptions,
): RemoteVectorStore<M> {
  return makeStub<M>('pinecone', _opts.dimensions, '@pinecone-database/pinecone');
}
export interface QdrantStubOptions {
  url: string;
  apiKey?: string;
  collection: string;
  dimensions: number;
}
export function createQdrantStub<M extends Record<string, unknown> = Record<string, unknown>>(
  _opts: QdrantStubOptions,
): RemoteVectorStore<M> {
  return makeStub<M>('qdrant', _opts.dimensions, '@qdrant/js-client-rest');
}
function makeStub<M extends Record<string, unknown>>(
  name: string,
  dimensions: number,
  pkg: string,
): RemoteVectorStore<M> {
  const unimpl = (op: string) => () => {
    throw new Error(
      `${name} adapter is a stub — the ${op} operation is not implemented. Install \`${pkg}\` and implement RemoteVectorStore, or use the Postgres (pgvector) backend.`,
    );
  };
  return {
    name,
    dimensions,
    upsert: unimpl('upsert'),
    queryByVector: unimpl('queryByVector'),
    delete: unimpl('delete'),
    count: unimpl('count'),
  };
}
