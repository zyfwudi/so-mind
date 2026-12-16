import type { Memory, RememberInput, RememberResult, RecallOptions, RecalledMemory } from '../memory.js';
import type { QueryInput, DocumentInterface } from '../rag/types.js';
import type { DocStore } from '../rag/retriever/index.js';
import { readLayer, type MemoryLayer } from '../layers.js';
import { readTrack } from '../track.js';

/**
 * LayeredMemory — the explicit "three-layer pyramid" view over a `Memory`.
 *
 * The kernel deliberately keeps `layer` / `sourceIds` as *reserved metadata*
 * (see `layers.ts`) and `Memory.drillDown` as a pure pointer-walk. This class
 * is the policy layer that composes those primitives into a first-class
 * layered structure: it writes the layer tag on `remember`, filters recall by
 * layer, and optionally attaches drill-down evidence.
 *
 * It is pure logic — no IO, no LLM, no agent/session identity. Those live in
 * `@so-memory/agent`, which now delegates its layer handling here rather than
 * reimplementing it.
 *
 * Composition (not inheritance) mirrors `Memory` itself: the underlying kernel
 * stays reachable via `.memory` so callers can drop to the raw API anytime.
 */
export interface LayeredRememberInput<M extends Record<string, unknown> = Record<string, unknown>>
  extends RememberInput<M> {
  /** Conceptual layer. Omitted → kernel treats it as L0. */
  layer?: MemoryLayer;
}

export interface LayeredRecallOptions extends RecallOptions {
  /**
   * Restrict results to these layers via post-filter. Default `[]` — every
   * layer is searched, and an L1 suppresses the raw evidence it was distilled
   * from (`preferDerived`), which is how redundancy is removed without making
   * raw evidence unreachable.
   *
   * Passing a non-empty array is a **debug switch** and its semantics may
   * change: it only constrains the `episodic` track. `knowledge` has no
   * L0→L1→L2 axis (its docs are authoritative sources, not distillation), so
   * it is never filtered by layer — filtering it is what used to make injected
   * knowledge silently unreachable.
   */
  layers?: MemoryLayer[];
  /** Attach drill-down evidence to each surviving hit. Default false. */
  autoDrillDown?: boolean;
  /** maxDepth forwarded to `drillDown` when `autoDrillDown` is on. Default 1. */
  drillDepth?: number;
}

export interface LayeredRecalledMemory<M extends Record<string, unknown> = Record<string, unknown>>
  extends RecalledMemory<M> {
  /** Lower-layer evidence, populated only when `autoDrillDown` is set. */
  evidence?: RecalledMemory<M>[];
}

export interface LayeredMemoryOptions {
  /**
   * Default layer filter for `recall`. Default `[]` (no filtering).
   *
   * The old default `['L1','L2']` was a recall-thinning heuristic: it hid raw
   * evidence so summaries would surface first. It also hid *knowledge*, which
   * is tagged L0 by origin and has no distillation axis, and it made a memory
   * that had been captured but not yet distilled completely unreachable. The
   * replacement is `preferDerived`: search everything, then let a distilled
   * memory suppress its own direct evidence, one hop only.
   */
  defaultRecallLayers?: MemoryLayer[];
}

export class LayeredMemory<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly memory: Memory<M>;
  private readonly defaultRecallLayers: MemoryLayer[];

  constructor(memory: Memory<M>, opts: LayeredMemoryOptions = {}) {
    this.memory = memory;
    this.defaultRecallLayers = opts.defaultRecallLayers ?? [];
  }

  get docStore(): DocStore<M> {
    return this.memory.docStore;
  }

  /**
   * Persist a memory tagged with its conceptual `layer` and (via
   * `RememberInput.sourceIds`) its drill-down pointers. The layer is written
   * into metadata so recall-time filtering and `readLayer` can see it; absent
   * layer keeps the kernel's L0 default and old corpora untouched.
   */
  async remember(input: LayeredRememberInput<M>): Promise<RememberResult> {
    const { layer, metadata, ...rest } = input;
    const mergedMeta = {
      ...(metadata ?? {}),
      ...(layer ? { layer } : {}),
    } as M;
    // `sourceIds` rides in `rest`: the kernel stamps it into metadata, which is
    // what `drillDown` (a metadata pointer-walk) follows.
    return this.memory.remember({
      ...rest,
      metadata: mergedMeta,
    });
  }

  /**
   * Recall, then (only when `layers` is explicitly given) filter by layer, and
   * optionally attach drill-down evidence. The layer filter is a pure
   * post-filter over the kernel's ranked hits — the kernel itself stays
   * layer-agnostic — and it applies to the `episodic` track only, because
   * `knowledge` has no distillation axis to filter on.
   */
  async recall(
    query: QueryInput,
    options: LayeredRecallOptions = {},
  ): Promise<LayeredRecalledMemory<M>[]> {
    const {
      layers = this.defaultRecallLayers,
      autoDrillDown = false,
      drillDepth = 1,
      ...recallOpts
    } = options;

    const hits = await this.memory.recall(query, recallOpts);

    const filtered =
      layers.length === 0
        ? hits
        : hits.filter((h) => {
            const meta = h.doc.metadata as Record<string, unknown>;
            // Knowledge is an authoritative source with no L0→L1→L2 axis; a
            // layer filter that judged it would drop it as if it were raw
            // evidence. Only episodic memories are layer-filtered.
            if (readTrack(meta) === 'knowledge') return true;
            return layers.includes(readLayer(meta));
          });

    if (!autoDrillDown) return filtered;

    return Promise.all(
      filtered.map(async (h) => {
        const evidence = await this.memory.drillDown(h, { maxDepth: drillDepth });
        return evidence.length > 0 ? { ...h, evidence } : h;
      }),
    );
  }

  /** Follow `metadata.sourceIds` down to lower-layer evidence. Delegates. */
  drillDown(
    hit: RecalledMemory<M>,
    opts: { maxDepth?: number } = {},
  ): Promise<RecalledMemory<M>[]> {
    return this.memory.drillDown(hit, opts);
  }

  /** Delete memories by id across every kernel store. Delegates. */
  forget(ids: string[]): Promise<void> {
    return this.memory.forget(ids);
  }

  /**
   * Collect documents of a given layer matching a broad query — the raw
   * material an upper layer distills from. Pure predicate version: no
   * agent/session semantics (that filtering lives in the agent facade).
   */
  async collectByLayer(
    query: QueryInput,
    layer: MemoryLayer,
    opts: { k?: number; filter?: (meta: Record<string, unknown>) => boolean } = {},
  ): Promise<DocumentInterface<M>[]> {
    const hits = await this.memory.recall(query, {
      k: opts.k ?? 100,
      readOnly: true,
      expand: 'parent',
    });
    return hits
      .filter((h) => {
        const meta = h.doc.metadata as Record<string, unknown>;
        if (readLayer(meta) !== layer) return false;
        return opts.filter ? opts.filter(meta) : true;
      })
      .map((h) => h.doc);
  }
}

/** Factory mirroring `createMemory`. */
export function createLayeredMemory<M extends Record<string, unknown> = Record<string, unknown>>(
  memory: Memory<M>,
  opts?: LayeredMemoryOptions,
): LayeredMemory<M> {
  return new LayeredMemory<M>(memory, opts);
}
