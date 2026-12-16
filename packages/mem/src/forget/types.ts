export type DeletionReason =
  | 'ttl'
  | 'contradiction'
  | 'interference'
  | 'low-strength'
  | 'manual';

export interface ForgettableMemory {
  id: string;
  content: string;

  concepts?: string[];
  embedding?: number[];

  createdAt: string;
  updatedAt: string;
  lastAccessedAt: string;
  accessCount: number;

  strength: number;
  importance: number;
  reinforcements: number;

  // Optional conceptual layer tag (e.g. 'L0'/'L1'/'L2'). Plain string to
  // keep forget decoupled from the layers module; consumed only by
  // layer-aware decay when a weight map is supplied.
  layer?: string;

  forgetAfter?: string;

  /** When decay was last applied; elapsed time is measured from here so repeated sweeps do not re-decay the same span. */
  lastDecayedAt?: string;
  /** Exempt from decay, low-strength, duplicate/contradiction/interference drops and eviction. TTL and explicit forget still apply. */
  pinned?: boolean;

  deleted?: boolean;
  deletedAt?: string;
  deletedReason?: DeletionReason;

  supersededBy?: string;
  supersedes?: string[];

  // L0 cursors owned by the agent layer's derivation pipeline. ISO strings, both
  // optional so legacy ledgers read back unchanged.
  /** Set once this L0 has been folded into the L1 beliefs. */
  distilledAt?: string;
  /**
   * For an L0 that grows (a session record that turns are appended to): how many
   * characters of it were already folded into beliefs. The next distill reads only the
   * text after this offset. Absent means the whole record, as for any other L0.
   */
  distilledChars?: number;
  /** Set when a derived belief lost a source and this L0 must be merged again. */
  requeuedAt?: string;
}
