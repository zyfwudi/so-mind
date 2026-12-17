import type { MemoryTrack, RetrievalExplain, StreamKind } from '@so-memory/mem';

/** Retrieval arms a playground recall can toggle. Mirrors the kernel's `StreamKind`. */
export type PlaygroundArm = StreamKind;

export interface PlaygroundStatus {
  /** Whether the vector arm is live (false → vectorless lane, fts + graph only). */
  vectorEnabled: boolean;
  /**
   * The vector arm is configured but parked after a transport failure; recall is
   * running vectorless until the cooldown ends and the next call probes again.
   */
  vectorDegraded: boolean;
  /** 'none' in the vectorless lane, where no embedder exists. */
  embedder: string;
  /** 0 in the vectorless lane. */
  dimensions: number;
  documents: number;
  chunks: number;
}

export interface PlaygroundUploadInput {
  /** Display label only — never used as a filesystem path. */
  name: string;
  content: string;
  /** Default `knowledge`. `episodic` lets you experiment with track filtering. */
  track?: MemoryTrack;
}

export interface PlaygroundDocument {
  id: string;
  name: string;
  track: MemoryTrack;
  chunks: number;
  chars: number;
  uploadedAt: string;
}

export interface PlaygroundRecallInput {
  query: string;
  /** Final top-k. Default 8. */
  k?: number;
  /** Arms to run. Omitted → every arm the store supports. */
  arms?: PlaygroundArm[];
  /** Per-arm RRF weight overrides. */
  weights?: Partial<Record<PlaygroundArm, number>>;
  /** Score-shape adaptive fusion weights. Default true (it is what makes `explain` meaningful). */
  adaptiveFusion?: boolean;
  /** Zero-cost rule-based query expansion. Default false. */
  ruleExpand?: boolean;
  /** Restrict to these tracks. Omitted → both, fused in one ranking. */
  tracks?: MemoryTrack[];
  /** Also run each arm alone so every hit can show its per-arm rank. Default true. */
  compareArms?: boolean;
}

export interface PlaygroundHit {
  id: string;
  /** Rank in the fused list, 1-based. */
  rank: number;
  score: number;
  /** Route that surfaced this hit as the winner. */
  source: string;
  track: MemoryTrack;
  docId?: string;
  docName?: string;
  chunkIndex?: number;
  chunkCount?: number;
  /** Heading breadcrumb of the chunk; indexed with it, not part of `text`. */
  headingPath?: string[];
  text: string;
  tokenCount: number;
  explain?: RetrievalExplain;
  /**
   * 1-based rank of this hit when each seed arm runs alone over a top-50 pool;
   * `null` = not in it. `graph_expand` is absent: it expands the other arms'
   * output and has no standalone ranking. The rank an arm had inside the fused
   * pool, and the RRF term it added, are in `explain.streams`.
   */
  armRanks?: Partial<Record<PlaygroundArm, number | null>>;
}

/** Query-level fusion setup — the same for every hit of one recall. */
export interface PlaygroundFusion {
  /** RRF weight each arm got for this query (0 = arm returned nothing). */
  weights: Record<string, number>;
  /** Adaptive derivation per arm that returned hits (absent when adaptive fusion is off). */
  reasons?: RetrievalExplain['reasons'];
  /** Query shape the routing rules saw. */
  features?: RetrievalExplain['features'];
}

export interface PlaygroundRecallResult {
  query: string;
  /** Arms that actually ran (after gating the vector arm off in the vectorless lane). */
  arms: PlaygroundArm[];
  /** Absent when no arm fused (no hits). */
  fusion?: PlaygroundFusion;
  hits: PlaygroundHit[];
  tookMs: number;
}
