import { resolve } from 'node:path';
import { FtsSearchIndex } from './fts-index.js';
import type { SynonymRegistry } from './synonyms.js';
import type { TokenizerOptions } from './tokenizer.js';
import type { IndexSchema } from '../types.js';
import type { DocumentInterface } from '../../rag/types.js';
import { closeDatabase } from '../../shared/sqlite-driver.js';

type Meta = Record<string, unknown>;

export interface OpenFtsIndexOptions<M extends Meta = Meta> {
  dbPath: string;
  /** Field schema. Defaults to a single ranked `pageContent` field. */
  schema?: IndexSchema<DocumentInterface<M>>;
  tokenizer?: TokenizerOptions;
  synonyms?: SynonymRegistry;
}

export interface OpenedFtsIndex<M extends Meta = Meta> {
  /** Concrete local index — keeps the synchronous method signatures. */
  fts: FtsSearchIndex<DocumentInterface<M>>;
  close(): void;
}

/** Default single-field FTS schema over `pageContent`. */
function defaultDocSchema<M extends Meta>(): IndexSchema<DocumentInterface<M>> {
  return {
    name: 'main',
    fields: [{ name: 'pageContent', weight: 1 }],
    getId: (d) => d.id ?? '',
    getField: (d, f) =>
      f === 'pageContent' ? d.pageContent : String((d.metadata as Meta)[f] ?? ''),
  };
}

export function openFtsIndex<M extends Meta = Meta>(
  opts: OpenFtsIndexOptions<M>,
): OpenedFtsIndex<M> {
  const dbPath = resolve(opts.dbPath);
  const fts = new FtsSearchIndex<DocumentInterface<M>>({
    schema: opts.schema ?? defaultDocSchema<M>(),
    dbPath,
    tokenizer: opts.tokenizer,
    synonyms: opts.synonyms,
  });
  return { fts, close: () => closeDatabase(dbPath) };
}
