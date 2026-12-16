export interface DocumentInput<M extends Record<string, unknown> = Record<string, unknown>> {
  id?: string;
  pageContent: string;
  metadata?: M;
  /** See {@link DocumentInterface.embedContent}. */
  embedContent?: string;
}

export interface DocumentInterface<M extends Record<string, unknown> = Record<string, unknown>> {
  id?: string;
  pageContent: string;
  metadata: M;
  embedContent?: string;
}

export type Modality = 'text' | 'markdown' | 'image' | 'pdf' | 'audio' | 'video' | (string & {});

export interface Asset<M extends Record<string, unknown> = Record<string, unknown>> {
  modality: Modality;
  uri?: string;
  data?: Buffer | string;
  metadata?: M;
}

export interface ScoredDocument<M extends Record<string, unknown> = Record<string, unknown>> {
  doc: DocumentInterface<M>;
  score: number;
  source?: string;
}

export interface RagQuery {
  text?: string;
  vector?: Float32Array;
  asset?: Asset;
  filter?: Record<string, unknown>;
  /**
   * Caller labels for the access pre-filter (see `PRINCIPALS_METADATA_KEY`),
   * forwarded to every arm that can apply it. Absent → no pre-filtering.
   */
  principals?: readonly string[];
  k?: number;
}

export type QueryInput = string | RagQuery;

export function normalizeQuery(input: QueryInput): RagQuery {
  return typeof input === 'string' ? { text: input } : input;
}
