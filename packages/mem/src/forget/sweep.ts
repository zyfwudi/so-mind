import {
  type ContradictionPair,
  findJaccardDuplicates,
  findVectorDuplicates,
  type Verdict,
} from './contradiction';
import { applyDecay, type DecayFn, exponentialDecay } from './decay';
import { gcTombstones, type EvictResult, softDelete } from './eviction';
import { defaultVerdict } from './heuristic-verdict';
import {
  applyInterference,
  type InterferenceEvent,
  type InterferenceOptions,
} from './interference';
import { type RetentionBreakdown, retentionScore, retentionScoreBreakdown } from './score';
import { recordAudit } from '../shared';
import type { ForgetStore } from './store';
import type { ForgettableMemory } from './types';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_TOMBSTONE_GRACE_MS = 7 * MS_PER_DAY;

export type ContradictionStrategy = 'jaccard' | 'vector' | 'both' | 'none';

export interface SweepOptions<T extends ForgettableMemory = ForgettableMemory> {
  decay?: DecayFn;
  contradictionStrategy?: ContradictionStrategy;
  jaccardThreshold?: number;
  vectorThreshold?: number;
  // Distinguishes duplication from logical contradiction (P vs ¬P) among the
  // vector-similar pairs. Defaults to the built-in heuristic (`defaultVerdict`)
  // when the strategy uses vectors; inject a real NLI/entailment model here.
  verdict?: Verdict<T>;
  // Whether a detected contradiction should let the newer memory supersede the
  // older one (update supersede links + soft-delete the loser). Off by default:
  // the built-in verdict is a heuristic and deleting the wrong memory is worse
  // than keeping a stale one, so contradictions are only *reported* until a
  // trusted verdict is injected and this is turned on.
  supersedeContradictions?: boolean;
  /**
   * Contradictions found outside the text detectors (e.g. knowledge-graph
   * conflicts). Receives the memories still eligible this pass; pair members
   * must be drawn from that list. Merged with the built-in contradictions.
   */
  pairProvider?: (surviving: T[]) => Array<ContradictionPair<T>> | Promise<Array<ContradictionPair<T>>>;
  /**
   * Act on `pairProvider` pairs (supersede + delete the loser). Off by default
   * and independent of `supersedeContradictions`: a provider's verdict covers
   * one fact, while deleting removes the whole memory.
   */
  supersedeProvidedPairs?: boolean;
  interference?: InterferenceOptions | false;
  lowStrengthThreshold?: number;
  tombstoneGraceMs?: number;
  dryRun?: boolean;
  now?: number;
  /**
   * Attach a per-decision `explain` breakdown to the result: for each dropped
   * memory, its retention-score decomposition, the reason it was dropped, and
   * (for duplicate/contradiction) the opponent it lost to plus the similarity.
   * Answers the assessment's question — "strength contributed how much, who was
   * the opponent, at what similarity". Off by default (opt-in, zero cost when
   * unset) so existing callers see no change.
   */
  explain?: boolean;
  /**
   * Safety valve. If the pass would soft-delete more than this fraction of the
   * memories it evaluated, it deletes NOTHING and reports `aborted` instead —
   * a bad threshold, a clock jump or a mis-tuned decay should not be able to
   * wipe a store in one run. Default 0.5. `1` (or more) disables the ratio check.
   */
  maxDropRatio?: number;
  /** Delete nothing if fewer than this many live memories would remain. Default 0. */
  minKeep?: number;
}

export type SweepDropReason = 'ttl' | 'duplicate' | 'contradiction' | 'low-strength';

/** One dropped memory's rationale — the explainable-forget payload. */
export interface SweepDropExplain {
  id: string;
  reason: SweepDropReason;
  /** Retention-score decomposition of the dropped memory. */
  score: RetentionBreakdown;
  /** For duplicate/contradiction: the surviving memory this one lost to. */
  opponentId?: string;
  /** Opponent's retention score (why it won). */
  opponentScore?: number;
  /** Pair similarity (duplicate/contradiction only). */
  similarity?: number;
  /** Verdict rationale, e.g. "opposite:broke/fixed" (contradiction only). */
  verdictReason?: string;
}

export interface SweepExplain {
  dropped: SweepDropExplain[];
}

export interface SweepResult<T extends ForgettableMemory> {
  decayed: number;
  ttlExpired: T[];
  // Pure duplicate pairs — the lower-retention side is soft-deleted.
  duplicates: Array<ContradictionPair<T>>;
  // Detected contradictions (P vs ¬P). Reported for explainability; only acted
  // on (supersede + delete) when `supersedeContradictions` is set.
  contradictions: Array<ContradictionPair<T>>;
  interfered: Array<InterferenceEvent<T>>;
  lowStrength: T[];
  tombstoneGc: EvictResult | null;
  softDeleted: number;
  dryRun: boolean;
  durationMs: number;
  /** Present only when `opts.explain` was set. Per-dropped-memory rationale. */
  explain?: SweepExplain;
  /**
   * Set when the safety valve tripped: nothing was deleted (the candidate lists
   * above still show what WOULD have gone, for audit). Absent on a normal run.
   */
  aborted?: { reason: 'max-drop-ratio' | 'min-keep'; wouldDrop: number; evaluated: number };
}

// Top-level orchestrator. Collapses the usual auto-forget +
// lesson-decay + consolidation decay tiers into one pass — but with
// the four optimizations baked in:
// adaptive decay curve, vector-cosine duplicate detection, retroactive
// interference, and tombstone-based deletion.
export async function sweep<T extends ForgettableMemory>(
  store: ForgetStore<T>,
  opts: SweepOptions<T> = {},
): Promise<SweepResult<T>> {
  const start = Date.now();
  const now = opts.now ?? Date.now();
  const decay = opts.decay ?? exponentialDecay();
  const lowStrengthThreshold = opts.lowStrengthThreshold ?? 0.1;
  const tombstoneGrace = opts.tombstoneGraceMs ?? DEFAULT_TOMBSTONE_GRACE_MS;
  const dryRun = opts.dryRun ?? false;
  const interferenceOpts = opts.interference === false ? null : (opts.interference ?? {});
  const strategy: ContradictionStrategy = opts.contradictionStrategy ?? 'jaccard';
  // Vector pairs get a verdict so contradiction can be told from duplication;
  // default to the built-in heuristic. Jaccard pairs are duplicates by nature.
  const verdict = opts.verdict ?? (defaultVerdict as Verdict<T>);

  const all = await store.list();
  const live = all.filter((m) => !m.deleted);

  const ttlExpired = live.filter((m) => m.forgetAfter && new Date(m.forgetAfter).getTime() <= now);
  const ttlIds = new Set(ttlExpired.map((m) => m.id));
  // Pinned memories only leave through TTL or an explicit forget.
  const surviving = live.filter((m) => !ttlIds.has(m.id) && !m.pinned);

  applyDecay(surviving, decay, now);

  const pairs: Array<ContradictionPair<T>> = [];
  if (strategy === 'jaccard' || strategy === 'both') {
    pairs.push(...findJaccardDuplicates(surviving, opts.jaccardThreshold ?? 0.9));
  }
  if (strategy === 'vector' || strategy === 'both') {
    pairs.push(...findVectorDuplicates(surviving, opts.vectorThreshold ?? 0.92, verdict));
  }

  // Split by relation: contradictions are handled separately (report-only by
  // default), everything else is treated as a duplicate.
  const duplicates = pairs.filter((p) => p.relation !== 'contradiction');
  const contradictions = pairs.filter((p) => p.relation === 'contradiction');
  const survivingIds = new Set(surviving.map((m) => m.id));
  const provided = opts.pairProvider
    ? (await opts.pairProvider(surviving)).filter(
        (p) => p.a.id !== p.b.id && survivingIds.has(p.a.id) && survivingIds.has(p.b.id),
      )
    : [];
  for (const p of provided) contradictions.push({ ...p, relation: 'contradiction' });

  // When explain is on, record per-drop rationale (opponent + similarity) as we
  // decide each drop, so the returned payload mirrors the actual decisions.
  const explainOn = opts.explain ?? false;
  const dropMeta = new Map<
    string,
    { reason: SweepDropReason; opponent?: T; similarity?: number; verdictReason?: string }
  >();

  // Duplicate: the lower retention score gets dropped, higher keeps the slot.
  const dropFromDup = new Set<string>();
  for (const pair of duplicates) {
    const sa = retentionScore(pair.a, undefined, now);
    const sb = retentionScore(pair.b, undefined, now);
    const loser = sa >= sb ? pair.b : pair.a;
    const winner = sa >= sb ? pair.a : pair.b;
    dropFromDup.add(loser.id);
    if (explainOn) {
      dropMeta.set(loser.id, {
        reason: 'duplicate',
        opponent: winner,
        similarity: pair.similarity,
        verdictReason: pair.verdictReason,
      });
    }
  }

  // Contradiction: only acted on when explicitly enabled. The newer memory
  // supersedes the older — we mark the loser for deletion and stage the
  // supersede-link updates on the winners.
  const supersede = opts.supersedeContradictions ?? false;
  const supersedeProvided = opts.supersedeProvidedPairs ?? false;
  const supersededIds = new Set<string>();
  const linkUpdates: T[] = [];
  for (const pair of contradictions) {
    if (!(pair.method === 'graph' ? supersedeProvided : supersede)) continue;
    const [winner, loser] =
      pair.winner === 'a'
        ? [pair.a, pair.b]
        : pair.winner === 'b'
          ? [pair.b, pair.a]
          : orderByRecency(pair.a, pair.b);
    if (supersededIds.has(winner.id)) continue; // already spent this pass
    supersededIds.add(loser.id);
    loser.supersededBy = winner.id;
    winner.supersedes = [...(winner.supersedes ?? []), loser.id];
    linkUpdates.push(winner);
    if (explainOn) {
      dropMeta.set(loser.id, {
        reason: 'contradiction',
        opponent: winner,
        similarity: pair.similarity,
        verdictReason: pair.verdictReason,
      });
    }
  }

  const interfered: Array<InterferenceEvent<T>> = [];
  if (interferenceOpts) {
    interfered.push(...applyInterference(surviving, interferenceOpts));
  }

  const lowStrength = surviving.filter(
    (m) => m.strength < lowStrengthThreshold && !dropFromDup.has(m.id) && !supersededIds.has(m.id),
  );
  const lowIds = new Set(lowStrength.map((m) => m.id));

  let softDeleted = 0;
  let tombstoneGc: EvictResult | null = null;

  // Safety valve: count distinct memories this pass would delete, compare with
  // the number evaluated. Applies to dry runs too so a preview shows the verdict.
  const wouldDropIds = new Set<string>([
    ...ttlIds,
    ...dropFromDup,
    ...supersededIds,
    ...lowIds,
  ]);
  const evaluated = live.filter((m) => !m.pinned).length;
  const maxDropRatio = opts.maxDropRatio ?? 0.5;
  const minKeep = opts.minKeep ?? 0;
  let aborted: SweepResult<T>['aborted'];
  if (wouldDropIds.size > 0 && evaluated > 0) {
    if (evaluated - wouldDropIds.size < minKeep) {
      aborted = { reason: 'min-keep', wouldDrop: wouldDropIds.size, evaluated };
    } else if (maxDropRatio < 1 && wouldDropIds.size / evaluated > maxDropRatio) {
      aborted = { reason: 'max-drop-ratio', wouldDrop: wouldDropIds.size, evaluated };
    }
  }
  if (aborted && !dryRun) {
    await recordAudit('forget_sweep_aborted', 'global', 'system', { ...aborted, maxDropRatio, minKeep });
  }

  if (!dryRun && !aborted) {
    // Persist decay + interference changes for items that aren't being
    // soft-deleted in this pass. Supersede-link updates on contradiction
    // winners are merged in (a winner is never also a loser this pass).
    const linkById = new Map(linkUpdates.map((m) => [m.id, m] as [string, T]));
    const toPersist = surviving.filter(
      (m) => !dropFromDup.has(m.id) && !lowIds.has(m.id) && !supersededIds.has(m.id),
    );
    if (toPersist.length > 0) {
      await store.setMany(toPersist.map((m) => [m.id, linkById.get(m.id) ?? m] as [string, T]));
    }

    if (ttlExpired.length > 0) {
      await softDelete(store, ttlExpired, 'ttl');
      softDeleted += ttlExpired.length;
      await recordAudit('forget_sweep', 'global', 'system', {
        reason: 'ttl',
        count: ttlExpired.length,
        ids: ttlExpired.map((m) => m.id),
      });
    }
    if (dropFromDup.size > 0) {
      const losers = surviving.filter((m) => dropFromDup.has(m.id));
      await softDelete(store, losers, 'contradiction');
      softDeleted += losers.length;
      await recordAudit('forget_sweep', 'global', 'system', {
        reason: 'duplicate',
        count: losers.length,
        ids: losers.map((m) => m.id),
        strategy,
        jaccardThreshold: opts.jaccardThreshold ?? 0.9,
        vectorThreshold: opts.vectorThreshold ?? 0.92,
      });
    }
    if (supersededIds.size > 0) {
      const losers = surviving.filter((m) => supersededIds.has(m.id));
      await softDelete(store, losers, 'contradiction');
      softDeleted += losers.length;
      await recordAudit('forget_sweep', 'global', 'system', {
        reason: 'contradiction',
        action: 'superseded',
        count: losers.length,
        supersededBy: Object.fromEntries(losers.map((m) => [m.id, m.supersededBy ?? ''])),
      });
    }
    if (lowStrength.length > 0) {
      await softDelete(store, lowStrength, 'low-strength');
      softDeleted += lowStrength.length;
      await recordAudit('forget_sweep', 'global', 'system', {
        reason: 'low-strength',
        count: lowStrength.length,
        ids: lowStrength.map((m) => m.id),
        lowStrengthThreshold,
      });
    }
    tombstoneGc = await gcTombstones(store, tombstoneGrace, now);
  }

  // Contradictions are always reported in the result for explainability; the
  // audit side-effect is a write, so it's skipped under dryRun like the rest.
  if (!dryRun && contradictions.length > 0) {
    await recordAudit('forget_sweep', 'global', 'system', {
      reason: 'contradiction',
      action: 'detected',
      count: contradictions.length,
      superseded: supersede,
      pairs: contradictions.map((p) => ({
        a: p.a.id,
        b: p.b.id,
        similarity: p.similarity,
        verdictReason: p.verdictReason,
      })),
    });
  }

  let explain: SweepExplain | undefined;
  if (explainOn) {
    const byId = new Map(all.map((m) => [m.id, m] as [string, T]));
    const dropped: SweepDropExplain[] = [];
    const push = (id: string, fallbackReason: SweepDropReason): void => {
      const m = byId.get(id);
      if (!m) return;
      const meta = dropMeta.get(id);
      const reason = meta?.reason ?? fallbackReason;
      const entry: SweepDropExplain = {
        id,
        reason,
        score: retentionScoreBreakdown(m, undefined, now),
      };
      if (meta?.opponent) {
        entry.opponentId = meta.opponent.id;
        entry.opponentScore = retentionScore(meta.opponent, undefined, now);
      }
      if (meta?.similarity !== undefined) entry.similarity = meta.similarity;
      if (meta?.verdictReason !== undefined) entry.verdictReason = meta.verdictReason;
      dropped.push(entry);
    };
    for (const m of ttlExpired) push(m.id, 'ttl');
    for (const id of dropFromDup) push(id, 'duplicate');
    for (const id of supersededIds) push(id, 'contradiction');
    for (const m of lowStrength) push(m.id, 'low-strength');
    explain = { dropped };
  }

  return {
    decayed: surviving.length,
    ttlExpired,
    duplicates,
    contradictions,
    interfered,
    lowStrength,
    tombstoneGc,
    softDeleted,
    dryRun,
    durationMs: Date.now() - start,
    explain,
    ...(aborted ? { aborted } : {}),
  };
}

// Newer memory wins a contradiction. Recency uses updatedAt, falling back to
// createdAt. Returns [winner, loser].
function orderByRecency<T extends ForgettableMemory>(a: T, b: T): [T, T] {
  const ta = new Date(a.updatedAt || a.createdAt).getTime();
  const tb = new Date(b.updatedAt || b.createdAt).getTime();
  return ta >= tb ? [a, b] : [b, a];
}
