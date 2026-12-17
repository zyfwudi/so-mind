import {
  type CapacityEvictOptions,
  type EvictResult,
  type ForgettableMemory,
  type ForgetStore,
  type GraphDecaySweepResult,
  type GraphStore,
  type PersistRetentionOptions,
  type PersistRetentionResult,
  type RetentionStore,
  type StaleSessionOptions,
  type StaleSessionResult,
  type SweepOptions,
  type SweepResult,
  capacityEvict,
  evictStaleSessions,
  graphDecaySweep,
  persistRetention,
  recordAudit,
} from '@so-memory/mem';

/**
 * Hard-forget orchestration facade (§4.5, step 9). Composes the kernel's
 * already-built forget primitives into ONE batch pass, in a SAFE, FIXED order,
 * each step audited, `dryRun` honored throughout. This is the independent
 * background entry point — recall never triggers it (soft forget already runs
 * in the ranker at read time). No `setInterval` here: scheduling is the host's
 * job (cron / hook), per the "we are a library" positioning.
 *
 * Fixed order (must not be reordered — it's asserted in tests):
 *   1. persistRetention  — score + classify tiers (read model for the rest).
 *   2. sweepForget       — kernel `sweep`: TTL→decay→contradiction→interference
 *                          →low-strength→softDelete→GC, then propagate drops to
 *                          the kernel stores.
 *   3. graphDecaySweep   — the knowledge graph forgets too: node/edge strength
 *                          decays weekly (floor 0.05). Without this the graph
 *                          grows unbounded while documents forget — asymmetric.
 *   4. capacityEvict     — cap total live items (lowest importance/strength go).
 *   5. evictStaleSessions— drop cold, never-accessed, weak sessions.
 *
 * Steps 4/5 soft-delete in the ledger; their drops are diffed and propagated to
 * the kernel stores (same contract as `sweepForget`) so nothing is stranded.
 */

export interface MaintenanceDeps {
  /** Ledger enumerated by retention scoring + sweep. */
  forgetLedger?: ForgetStore<ForgettableMemory>;
  /** Persisted retention tiers (step 1). Skipped when absent. */
  retentionStore?: RetentionStore;
  /** Knowledge graph swept in step 3. Skipped when absent. */
  graph?: GraphStore;
  /**
   * The sweep runner — `AgentMemory.sweepForget`, which owns the ledger-diff →
   * kernel `forget` propagation and honors `dryRun`. Injected so runMaintenance
   * doesn't duplicate that propagation logic.
   */
  runSweep: (opts: SweepOptions) => Promise<SweepResult<ForgettableMemory>>;
  /**
   * Propagate ids soft-deleted by capacity / stale eviction into the kernel
   * stores (typically `Memory.forget`). Called only for real (non-dryRun) runs
   * with the newly-dropped ids. Omitted → ledger tombstones only.
   */
  propagateDeletes?: (ids: string[]) => Promise<void>;
}

export interface RunMaintenanceOptions {
  /** Preview only — no step writes to any store. Default false. */
  dryRun?: boolean;
  /** Retention scoring options, or `false` to skip step 1. */
  retention?: PersistRetentionOptions | false;
  /** Sweep options, or `false` to skip step 2. */
  sweep?: SweepOptions | false;
  /** Run graph decay (step 3). Default true when a graph is present. */
  graphDecay?: boolean;
  /** Capacity cap (step 4). Required to run — needs `maxItems`. */
  capacity?: CapacityEvictOptions | false;
  /** Stale-session eviction options (step 5), or `false` to skip. */
  staleSessions?: StaleSessionOptions | false;
  /** Clock override (tests) threaded to every step that accepts one. */
  now?: number;
}

export interface MaintenanceReport {
  dryRun: boolean;
  /** Names of the steps that actually ran, in execution order (audit trail). */
  steps: string[];
  retention?: PersistRetentionResult;
  sweep?: SweepResult<ForgettableMemory>;
  graphDecay?: GraphDecaySweepResult;
  capacityEvicted?: EvictResult;
  staleSessions?: StaleSessionResult;
}

async function deletedLedgerIds(ledger: ForgetStore<ForgettableMemory>): Promise<Set<string>> {
  const all = await ledger.list();
  return new Set(all.filter((m) => m.deleted).map((m) => m.id));
}

/**
 * Run the maintenance pass. Steps are gated by (a) their option not being
 * `false` and (b) their required dependency being present. On `dryRun`, no step
 * mutates a store — retention/graph/capacity/stale writes are skipped and the
 * sweep runs in kernel dry-run mode. Every executed step emits one audit row.
 */
export async function runMaintenance(
  deps: MaintenanceDeps,
  opts: RunMaintenanceOptions = {},
): Promise<MaintenanceReport> {
  const dryRun = opts.dryRun ?? false;
  const now = opts.now ?? Date.now();
  const report: MaintenanceReport = { dryRun, steps: [] };

  const mark = (step: string, details?: Record<string, unknown>) => {
    report.steps.push(step);
    void recordAudit('maintenance_step', step, 'system', { dryRun, ...details });
  };

  // --- 1. persistRetention -----------------------------------------------
  if (opts.retention !== false && deps.forgetLedger && deps.retentionStore) {
    if (dryRun) {
      mark('persistRetention', { skipped: 'dryRun' });
    } else {
      report.retention = await persistRetention(deps.forgetLedger, deps.retentionStore, {
        now,
        ...(opts.retention ?? {}),
      });
      mark('persistRetention', { total: report.retention.total });
    }
  }

  // --- 2. sweepForget ----------------------------------------------------
  if (opts.sweep !== false && deps.forgetLedger) {
    report.sweep = await deps.runSweep({ now, dryRun, ...(opts.sweep ?? {}) });
    mark('sweepForget', {
      softDeleted: report.sweep.softDeleted,
      ...(report.sweep.aborted ? { aborted: report.sweep.aborted } : {}),
    });
  }

  // --- 3. graphDecaySweep ------------------------------------------------
  if (opts.graphDecay !== false && deps.graph) {
    if (dryRun) {
      mark('graphDecaySweep', { skipped: 'dryRun' });
    } else {
      report.graphDecay = await graphDecaySweep(deps.graph, now);
      mark('graphDecaySweep', {
        nodesDecayed: report.graphDecay.nodesDecayed,
        edgesDecayed: report.graphDecay.edgesDecayed,
      });
    }
  }

  // --- 4/5. capacity + stale eviction ------------------------------------
  // Both soft-delete in the ledger; diff the deleted-set around the pair and
  // propagate newly-dropped ids to the kernel (mirrors sweepForget's contract).
  const wantsEviction = (!!opts.capacity || opts.staleSessions !== false) && !!deps.forgetLedger;
  if (wantsEviction && deps.forgetLedger) {
    const before = dryRun ? new Set<string>() : await deletedLedgerIds(deps.forgetLedger);

    if (opts.capacity) {
      if (dryRun) {
        mark('capacityEvict', { skipped: 'dryRun' });
      } else {
        report.capacityEvicted = await capacityEvict(deps.forgetLedger, opts.capacity, now);
        mark('capacityEvict', { evicted: report.capacityEvicted.count });
      }
    }

    if (opts.staleSessions !== false) {
      if (dryRun) {
        mark('evictStaleSessions', { skipped: 'dryRun' });
      } else {
        report.staleSessions = await evictStaleSessions(
          deps.forgetLedger,
          opts.staleSessions ?? {},
          now,
        );
        mark('evictStaleSessions', { evicted: report.staleSessions.evicted });
      }
    }

    if (!dryRun && deps.propagateDeletes) {
      const after = await deletedLedgerIds(deps.forgetLedger);
      const dropped = [...after].filter((id) => !before.has(id));
      if (dropped.length > 0) await deps.propagateDeletes(dropped);
    }
  }

  return report;
}
