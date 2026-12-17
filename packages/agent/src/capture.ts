import {
  type Asset,
  type DocumentInterface,
  MissingLoaderDependencyError,
  type ModalityRegistry,
  TextLoader,
  defaultModalityRegistry,
  sha256Fingerprint,
} from '@so-memory/mem';

/**
 * Write-side dedup — a fingerprint-window cache. `agentId + content prefix` is
 * hashed (kernel `sha256Fingerprint`); a repeat within the TTL window is
 * dropped. Zero LLM, first stage of the capture pipeline (§4.1: dedup → redact
 * → compress). In-memory + best-effort — process-local, not a durability layer.
 */
export interface DedupOptions {
  /** Chars of content hashed after the agentId. Default 200. */
  prefixLength?: number;
  /** How long a fingerprint suppresses repeats, ms. Default 5 min. */
  ttlMs?: number;
  /** Clock override (tests). */
  now?: () => number;
}

export class CaptureDedup {
  private readonly seen = new Map<string, number>();
  private readonly prefixLength: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: DedupOptions = {}) {
    this.prefixLength = opts.prefixLength ?? 200;
    this.ttlMs = opts.ttlMs ?? 5 * 60 * 1000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * True when this (agentId, content) was seen within the TTL window. On a miss
   * (or expiry) records the fingerprint and returns false. Side-effecting by
   * design — one call per capture attempt.
   */
  isDuplicate(agentId: string, content: string): boolean {
    const fp = sha256Fingerprint(`${agentId}:${content.slice(0, this.prefixLength)}`, 'cap_');
    const now = this.now();
    const last = this.seen.get(fp);
    if (last !== undefined && now - last < this.ttlMs) return true;
    this.seen.set(fp, now);
    // Opportunistic prune of expired entries so the map can't grow unbounded.
    if (this.seen.size > 1024) {
      for (const [k, t] of this.seen) if (now - t >= this.ttlMs) this.seen.delete(k);
    }
    return false;
  }
}

/**
 * Minimal remember surface the capture pipeline needs — satisfied by
 * `AgentMemory.remember`. Kept structural so this module doesn't depend on the
 * full facade.
 */
/**
 * Sharing labels for ingested knowledge. Same fields `remember` takes. Left
 * unset the knowledge stays private to its writer: sharing is an explicit act,
 * and `memberships` (a read-side label) is deliberately NOT used as a write
 * default, which would turn documents team-visible without the user knowing.
 */
export interface KnowledgeAcl {
  visibility?: 'private' | 'team' | 'agent' | 'restricted' | 'task';
  scopeTags?: string[];
  allowAgents?: string[];
  allowUsers?: string[];
  allowRoles?: string[];
}

export interface CaptureTarget<M extends Record<string, unknown> = Record<string, unknown>> {
  remember(
    input: { content: string; sessionId?: string; metadata?: M } & KnowledgeAcl,
  ): Promise<{ id: string }>;
}

export interface CaptureAssetOptions<M extends Record<string, unknown> = Record<string, unknown>> {
  /** Registry to resolve the loader. Defaults to the kernel's shared registry. */
  registry?: ModalityRegistry;
  sessionId?: string;
  /** Extra metadata merged into each produced document's memory. */
  metadata?: M;
  /** Sharing labels applied to every produced memory. Default: private to the writer. */
  acl?: KnowledgeAcl;
  /**
   * When a loader's optional peer dependency is missing (e.g. `pdf-parse`),
   * fall back to reading the asset as plain text instead of throwing. Default
   * true — aligns with the "optional peerDependency, don't block capture"
   * convention (§4.1). Set false to surface the missing-dependency error.
   */
  degradeOnMissingLoaderDep?: boolean;
}

export interface CaptureAssetResult {
  /** Memory ids created (one per document the loader emitted). */
  ids: string[];
  /** Documents that were captured (post-load, pre-remember). */
  documentCount: number;
  /**
   * Set when the primary loader's peer dependency was missing and the asset was
   * captured as plain text instead. Names the modality that degraded.
   */
  degradedFrom?: string;
}

/**
 * Multi-modal capture: `asset → ModalityRegistry.load → DocumentInterface →
 * remember`. Tiered chunking of long documents happens inside the kernel's
 * `remember` when a splitter is configured. Each memory is tagged
 * `sourceType: <modality>` so recall can explain "this came from a PDF".
 *
 * When the resolved loader's optional peer dependency is missing (e.g.
 * `pdf-parse` not installed), by default the asset is re-read as plain text via
 * `TextLoader` rather than aborting — set `degradeOnMissingLoaderDep: false` to
 * surface the error instead (§4.1: optional peerDependency, don't block capture).
 */
export async function captureAsset<M extends Record<string, unknown> = Record<string, unknown>>(
  target: CaptureTarget<M>,
  asset: Asset,
  opts: CaptureAssetOptions<M> = {},
): Promise<CaptureAssetResult> {
  const registry = opts.registry ?? defaultModalityRegistry;
  const loader = registry.resolve(asset);
  if (!loader) {
    throw new Error(`captureAsset: no loader registered for modality '${asset.modality}'`);
  }
  const degrade = opts.degradeOnMissingLoaderDep ?? true;

  // Collect the loader's documents up front. A missing-dependency error is
  // thrown before the first document is yielded, so on that specific error
  // nothing has been remembered yet and we can cleanly fall back to text.
  let docs: DocumentInterface[];
  let degradedFrom: string | undefined;
  try {
    docs = await collectDocs(loader.load(asset));
  } catch (err) {
    if (!degrade || !(err instanceof MissingLoaderDependencyError)) throw err;
    degradedFrom = asset.modality;
    // Re-read the same bytes as plain text — TextLoader handles data/uri.
    docs = await collectDocs(new TextLoader().load({ ...asset, modality: 'text' }));
  }

  const ids: string[] = [];
  for (const doc of docs) {
    const metadata = {
      // Asset ingest defaults to the knowledge track; caller/loader metadata
      // spread after can still override `track` explicitly.
      track: 'knowledge',
      ...(opts.metadata ?? {}),
      ...(doc.metadata ?? {}),
      sourceType: asset.modality,
      ...(degradedFrom ? { degradedFrom } : {}),
    } as unknown as M;
    const res = await target.remember({
      content: doc.pageContent,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.acl ?? {}),
      metadata,
    });
    ids.push(res.id);
  }
  return {
    ids,
    documentCount: docs.length,
    ...(degradedFrom ? { degradedFrom } : {}),
  };
}

async function collectDocs(stream: AsyncIterable<DocumentInterface>): Promise<DocumentInterface[]> {
  const out: DocumentInterface[] = [];
  for await (const doc of stream) out.push(doc);
  return out;
}
