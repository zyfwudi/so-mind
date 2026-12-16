export interface RetrievalQuery {
  /** Free-text query string (consumed by FTS, lesson recall, node FTS streams). */
  text?: string;
  /** Named entities for graph entity-search expansion. */
  entities?: string[];
  /** Seed sourceIds for graph expansion-from-IDs. */
  seedSourceIds?: string[];
  /** Project / tenant scope. */
  project?: string;
  /** Temporal point for graph asOf queries. */
  asOf?: string;
  /**
   * Caller labels for the access pre-filter (see `PRINCIPALS_METADATA_KEY`).
   * Honoured by the vector and FTS streams. Graph and lesson streams do not read
   * it — their hits are resolved to docs afterwards, where the caller's own check
   * applies.
   */
  principals?: readonly string[];
}

export interface RetrievalHit {
  /** Identifier of the underlying source (lesson id, doc id, observation id, ...). */
  sourceId: string;
  /** Raw score from the stream (BM25, dijkstra-weighted path score, recall score, ...). */
  score: number;
  /** Position within the stream's own ranked output. Filled in if absent. */
  rank?: number;
  /** Stream-specific extra payload (graphContext, nodeName, source doc, ...). */
  metadata?: Record<string, unknown>;
}

export interface RetrievalStream {
  /** Stable identifier used as a key in the fused result. */
  name: string;
  /** Weight applied to this stream's RRF contribution. Defaults to FusionOptions.defaultWeight. */
  weight?: number;
  run(query: RetrievalQuery): Promise<RetrievalHit[]>;
}

export interface FusionOptions {
  /** RRF k constant. Default 60. */
  k?: number;
  /** Truncate the fused output to N. */
  limit?: number;
  /** Weight assigned to streams that don't set their own. Default 1.0. */
  defaultWeight?: number;
}

export interface HybridStreamContribution {
  rank: number;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface HybridResult {
  sourceId: string;
  fusedScore: number;
  /** Per-stream rank/score/metadata, keyed by stream.name. */
  streams: Record<string, HybridStreamContribution>;
}
