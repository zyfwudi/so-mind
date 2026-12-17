import {
  Document,
  MEMORY_TRACK_METADATA_KEY,
  TieredMarkdownSplitter,
  sha256Fingerprint,
  type Asset,
  type TextSplitter,
} from '@so-memory/mem';
import type { IngestMultiVectorResult, SubDocGenerator } from '../retrieval.js';
import type { CaptureAssetResult, KnowledgeAcl } from '../capture.js';
import { SUMMARY_METADATA_KEY } from '../assemble-context.js';
import { LocalDirSource, type KnowledgeSource, readFileText } from './source.js';
import { INGESTED_AT_METADATA_KEY } from './versioning.js';
import {
  HEADING_PATH_METADATA_KEY,
  SECTION_COUNT_METADATA_KEY,
  SECTION_ID_PREFIX,
  SECTION_INDEX_METADATA_KEY,
} from './sections.js';

/** What a version reconciliation changed; mirrors `AgentMemory.reconcileKnowledgeVersions`. */
export interface ReconcileVersionsOutcome {
  superseded: Array<{ id: string; by: string; sourceUri: string }>;
  revived: string[];
}

/** Metadata key holding a knowledge document's directory title (filename / first heading). */
export const TITLE_METADATA_KEY = 'title' as const;

/**
 * Minimal facade surface `ingestKnowledge` needs — satisfied by `AgentMemory`.
 * Structural so this module doesn't depend on the full class.
 */
export interface KnowledgeTarget<M extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * Whether the target can write vector rows. `false` → text sources go
   * through `remember` instead of `captureDocument`. Omit (or `true`) for
   * targets that always have a vector arm.
   *
   * This has to be declared rather than inferred from the presence of
   * `captureDocument`: a class instance exposes that method regardless of
   * whether its underlying store has an embedder.
   */
  vectorEnabled?: boolean;
  /**
   * MultiVector ingest. Only usable when there is a vector arm; it writes
   * vector rows and nothing else.
   */
  captureDocument?(
    input: {
      content: string;
      metadata?: M;
      generator?: SubDocGenerator;
      splitter?: TextSplitter;
    } & KnowledgeAcl,
  ): Promise<IngestMultiVectorResult & { deduped?: boolean }>;
  captureAsset(
    asset: Asset,
    opts?: { metadata?: M; acl?: KnowledgeAcl },
  ): Promise<CaptureAssetResult>;
  /**
   * Plain write used when there is no vector arm. Keeps the document reachable
   * through FTS / docStore instead of failing the whole ingest.
   */
  remember?(
    input: { id?: string; content: string; metadata?: M } & KnowledgeAcl,
  ): Promise<{ id: string; deduped?: boolean; tombstoned?: boolean }>;
  /**
   * Hide older versions of the sources just ingested. Called once after the scan
   * with every `sourceUri` touched, so the store is walked once, not per file.
   * Omitted → re-ingested documents leave their old versions in place.
   */
  reconcileVersions?(opts: { sourceUris: string[] }): Promise<ReconcileVersionsOutcome>;
}

/** True when text sources should take the MultiVector path. */
function usesMultiVector<M extends Record<string, unknown>>(target: KnowledgeTarget<M>): boolean {
  return !!target.captureDocument && target.vectorEnabled !== false;
}

export interface IngestKnowledgeOptions<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Extra metadata merged onto every ingested document. */
  metadata?: M;
  /** Optional LLM sub-doc generator (summaries / questions) for text docs. */
  generator?: SubDocGenerator;
  /** Splitter override for text docs. Default kernel `TieredMarkdownSplitter`. */
  splitter?: TextSplitter;
  /**
   * Who may read what is ingested. Omitted → private to the ingesting
   * agent/user. Sharing to a team / agent / user list is opt-in per call.
   */
  visibility?: KnowledgeAcl['visibility'];
  scopeTags?: string[];
  allowAgents?: string[];
  allowUsers?: string[];
  allowRoles?: string[];
  /** Version stamp (epoch ms) for this pass. Default `Date.now()`; override in tests. */
  ingestedAt?: number;
}

export interface IngestKnowledgeResult {
  /** Number of source files/assets processed. */
  sources: number;
  /**
   * One id per text document ingested: the parent memory, or on the vectorless
   * lane the single memory / first section of a split document.
   */
  documentIds: string[];
  /** Every section memory written for documents split on the vectorless lane. */
  chunkIds: string[];
  /** Memory ids created by asset loaders (pdf/image → possibly many per file). */
  assetIds: string[];
  /** Sources skipped because their content was empty / unreadable. */
  skipped: number;
  /** Older versions of the ingested sources that were hidden from recall. */
  supersededIds: string[];
  /**
   * Per-source failures. A single bad source never aborts the scan, so callers
   * still get every document that succeeded plus a list of what didn't.
   */
  errors: Array<{ sourceUri?: string; message: string }>;
}

/** Modalities routed through the asset-loader path rather than text ingest. */
const ASSET_MODALITIES = new Set(['pdf', 'image', 'audio', 'video']);

/**
 * Ingest a knowledge source into the agent's memory as the **knowledge track**
 * (single store, `track: 'knowledge'` tag — see `captureDocument` /
 * `captureAsset` defaults). Text / markdown go through `captureDocument` so they
 * get tiered chunking + MultiVector; binary modalities (pdf / image) go through
 * `captureAsset` so the modality loaders run. Each memory carries `sourceUri`
 * for provenance in explainable recall.
 *
 * Vectorless lane: when the target has no vector arm it omits
 * `captureDocument` (that path writes only vector rows, so there would be
 * nothing to retrieve) and supplies `remember` instead. A document that splits
 * into several sections is written one `remember` per section (docStore + FTS),
 * so recall lands on the answering section rather than injecting the whole
 * document; a document that stays one chunk is written whole. This mirrors the
 * Playground's upload path. A target with neither is a wiring error and throws.
 *
 * Fault isolation: one failing source is recorded in `errors` and the scan
 * continues, so a single bad file can never discard the documents that already
 * succeeded. Unreadable / empty sources are counted as `skipped`, not fatal.
 *
 * Idempotency: both paths derive their id as a content hash, so re-ingesting an
 * unchanged file overwrites (no duplicate) rather than piling up copies. The
 * ids are NOT interchangeable though — `captureDocument` uses the `par_`
 * prefix, a whole-document `remember` uses `mem_`, and a section uses
 * `kdoc_<document hash>:<index>`. Re-ingesting the same file after switching
 * lanes therefore creates one record per lane instead of replacing the first.
 */
export async function ingestKnowledge<M extends Record<string, unknown> = Record<string, unknown>>(
  target: KnowledgeTarget<M>,
  source: KnowledgeSource,
  opts: IngestKnowledgeOptions<M> = {},
): Promise<IngestKnowledgeResult> {
  const documentIds: string[] = [];
  const chunkIds: string[] = [];
  const assetIds: string[] = [];
  const errors: Array<{ sourceUri?: string; message: string }> = [];
  let sources = 0;
  let skipped = 0;
  // Built on first vectorless text source; the splitter caches per-text state, so one per pass.
  let splitter: TextSplitter | undefined;

  const multiVector = usesMultiVector(target);
  // Narrowed once here so the loop body needs no non-null assertions. Bind to
  // the target: these are usually instance methods, and detaching them would
  // drop `this` (the facade reads its own stores inside).
  const captureDocument = multiVector ? target.captureDocument?.bind(target) : undefined;
  const remember = multiVector ? undefined : target.remember?.bind(target);
  if (!multiVector && !remember) {
    throw new Error(
      'ingestKnowledge: target has no vector arm, so it must provide `remember` for text sources',
    );
  }

  const acl: KnowledgeAcl = {
    ...(opts.visibility ? { visibility: opts.visibility } : {}),
    ...(opts.scopeTags && opts.scopeTags.length > 0 ? { scopeTags: opts.scopeTags } : {}),
    ...(opts.allowAgents && opts.allowAgents.length > 0 ? { allowAgents: opts.allowAgents } : {}),
    ...(opts.allowUsers && opts.allowUsers.length > 0 ? { allowUsers: opts.allowUsers } : {}),
    ...(opts.allowRoles && opts.allowRoles.length > 0 ? { allowRoles: opts.allowRoles } : {}),
  };
  const hasAcl = Object.keys(acl).length > 0;

  // One stamp per pass: every document a source yields in this pass shares it,
  // which is how a multi-document source (a PDF, one memory per page) is told
  // apart from two successive versions of the same file.
  const ingestedAt = opts.ingestedAt ?? Date.now();
  const touchedUris = new Set<string>();

  for await (const asset of source.scan()) {
    sources++;
    const sourceUri = (asset.metadata as Record<string, unknown>)?.sourceUri;
    if (typeof sourceUri === 'string' && sourceUri) touchedUris.add(sourceUri);
    const baseMeta = {
      ...(opts.metadata ?? {}),
      ...(sourceUri ? { sourceUri, [INGESTED_AT_METADATA_KEY]: ingestedAt } : {}),
    } as M;

    // Isolate each source: a loader / write failure is reported, never allowed
    // to abort the scan and discard already-ingested documents.
    try {
      if (ASSET_MODALITIES.has(asset.modality)) {
        // Binary modality → loader path. captureAsset already tags track:knowledge
        // + sourceType; merge our provenance metadata on top.
        const res = await target.captureAsset(asset, {
          metadata: baseMeta,
          ...(hasAcl ? { acl } : {}),
        });
        if (res.ids.length === 0) skipped++;
        else assetIds.push(...res.ids);
        continue;
      }

      const content = await loadText(asset);
      if (!content?.trim()) {
        skipped++;
        continue;
      }
      const metadata = {
        ...baseMeta,
        sourceType: asset.modality,
        // Directory fields (zero-LLM): a title + first-paragraph summary so cold
        // start can inject an index entry (title + summary + id) without the
        // body. The model pulls the full chunk(s) via `<<expand:knowledge:…>>`.
        ...deriveDirectoryFields(content, sourceUri),
      } as M;

      if (captureDocument) {
        // Vector lane → long-document ingest: tiered chunking + MultiVector.
        // captureDocument defaults track:knowledge.
        const res = await captureDocument({
          content,
          metadata,
          ...acl,
          ...(opts.generator ? { generator: opts.generator } : {}),
          ...(opts.splitter ? { splitter: opts.splitter } : {}),
        });
        if (res.deduped || !res.parentId) skipped++;
        else documentIds.push(res.parentId);
      } else if (remember) {
        // Vectorless lane → land the document in docStore + FTS through
        // `remember`. A document that splits into sections is written one
        // memory per section so recall returns the answering section, not the
        // whole document. Tag the track explicitly: this path does not go
        // through captureDocument's default.
        splitter ??= opts.splitter ?? new TieredMarkdownSplitter({ prefixHeadingPath: true });
        const sections = await splitSections(splitter, content);
        if (sections.length > 1) {
          const written = await writeSections(remember, sections, {
            content,
            metadata,
            acl,
          });
          if (written.length === 0) skipped++;
          else {
            documentIds.push(written[0] as string);
            chunkIds.push(...written);
          }
        } else {
          const res = await remember({
            content,
            metadata: { [MEMORY_TRACK_METADATA_KEY]: 'knowledge', ...metadata } as M,
            ...acl,
          });
          if (res.deduped || !res.id) skipped++;
          else documentIds.push(res.id);
        }
      }
    } catch (err) {
      errors.push({
        ...(typeof sourceUri === 'string' && sourceUri ? { sourceUri } : {}),
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Reconcile only after the scan: a source that failed above must not cause its
  // previous (still good) version to be hidden, and the store is walked once.
  const failedUris = new Set(errors.map((e) => e.sourceUri).filter((u): u is string => !!u));
  const reconcileUris = [...touchedUris].filter((u) => !failedUris.has(u));
  let supersededIds: string[] = [];
  if (target.reconcileVersions && reconcileUris.length > 0) {
    try {
      const out = await target.reconcileVersions({ sourceUris: reconcileUris });
      supersededIds = out.superseded.map((s) => s.id);
    } catch (err) {
      errors.push({
        message: `version reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { sources, documentIds, chunkIds, assetIds, skipped, supersededIds, errors };
}

export {
  HEADING_PATH_METADATA_KEY,
  SECTION_COUNT_METADATA_KEY,
  SECTION_INDEX_METADATA_KEY,
} from './sections.js';

interface Section {
  /** Stored and indexed text: heading breadcrumb + body when the splitter adds one. */
  text: string;
  headingPath?: string[];
}

async function splitSections(splitter: TextSplitter, content: string): Promise<Section[]> {
  const chunks = await splitter.splitDocuments([
    new Document({ pageContent: content, metadata: {} }),
  ]);
  const out: Section[] = [];
  for (const c of chunks) {
    if (!c.pageContent.trim()) continue;
    const headingPath = c.metadata.headingPath as string[] | undefined;
    out.push({
      // `embedContent` carries the breadcrumb; storing it makes FTS match a section
      // whose body never names the document's topic (e.g. a bare component table).
      text: c.embedContent ?? c.pageContent,
      ...(headingPath && headingPath.length > 0 ? { headingPath } : {}),
    });
  }
  return out;
}

/** Write each section as its own memory; returns the ids actually written. */
async function writeSections<M extends Record<string, unknown>>(
  remember: NonNullable<KnowledgeTarget<M>['remember']>,
  sections: Section[],
  doc: { content: string; metadata: M; acl: KnowledgeAcl },
): Promise<string[]> {
  const docId = sha256Fingerprint(doc.content, SECTION_ID_PREFIX);
  // The document-level summary describes the whole file; on a section it would
  // misdescribe it, so let the reference form fall back to the section's own text.
  const { [SUMMARY_METADATA_KEY]: _summary, ...shared } = doc.metadata as Record<string, unknown>;
  const written: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i] as Section;
    const res = await remember({
      id: `${docId}:${i}`,
      content: s.text,
      metadata: {
        [MEMORY_TRACK_METADATA_KEY]: 'knowledge',
        ...shared,
        [SECTION_INDEX_METADATA_KEY]: i,
        [SECTION_COUNT_METADATA_KEY]: sections.length,
        ...(s.headingPath ? { [HEADING_PATH_METADATA_KEY]: s.headingPath } : {}),
      } as unknown as M,
      ...doc.acl,
    });
    if (res.id && !res.deduped && !res.tombstoned) written.push(res.id);
  }
  return written;
}

/**
 * Convenience: ingest every markdown/text file under a directory as knowledge.
 * Wraps `LocalDirSource` + `ingestKnowledge`.
 */
export function ingestKnowledgeDir<M extends Record<string, unknown> = Record<string, unknown>>(
  target: KnowledgeTarget<M>,
  dir: string,
  opts: IngestKnowledgeOptions<M> = {},
): Promise<IngestKnowledgeResult> {
  return ingestKnowledge<M>(target, new LocalDirSource(dir), opts);
}

/** Read an asset's text: prefer inline `data`, else read the local `file://` uri. */
async function loadText(asset: Asset): Promise<string | undefined> {
  if (typeof asset.data === 'string') return asset.data;
  if (asset.data instanceof Buffer) return asset.data.toString('utf8');
  if (asset.uri?.startsWith('file://')) {
    const { fileURLToPath } = await import('node:url');
    try {
      return await readFileText(fileURLToPath(asset.uri));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Cap on the stored summary so a directory entry stays index-sized, never a body. */
const SUMMARY_MAX_CHARS = 280;

/**
 * Derive zero-LLM directory fields for a knowledge document: a `title` and a
 * first-paragraph `summary`. Both are cheap, deterministic reads of the content
 * (never an LLM call) so ingest stays offline-capable — the injected knowledge
 * directory is title + summary + id, and the body is fetched on demand.
 *
 *   - title  : the first markdown heading (`# …`), else the first non-empty
 *              line, else the source filename, capped.
 *   - summary: the first non-empty paragraph (after the title line), capped.
 */
export function deriveDirectoryFields(
  content: string,
  sourceUri: unknown,
): { [TITLE_METADATA_KEY]?: string; [SUMMARY_METADATA_KEY]?: string } {
  const out: { [TITLE_METADATA_KEY]?: string; [SUMMARY_METADATA_KEY]?: string } = {};
  const title = deriveTitle(content, sourceUri);
  if (title) out[TITLE_METADATA_KEY] = title;
  const summary = deriveSummary(content, title);
  if (summary) out[SUMMARY_METADATA_KEY] = summary;
  return out;
}

/** First heading / first line / filename, whichever is found first. */
function deriveTitle(content: string, sourceUri: unknown): string | undefined {
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    return cap(heading ? heading[1].trim() : line, 120);
  }
  // Empty / whitespace-only content → fall back to the source filename.
  if (typeof sourceUri === 'string' && sourceUri) {
    const name = sourceUri.split(/[\\/]/).pop();
    if (name) return cap(name, 120);
  }
  return undefined;
}

/** First paragraph that isn't the title line, capped to keep the entry index-sized. */
function deriveSummary(content: string, title: string | undefined): string | undefined {
  const paras = content
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
  for (const p of paras) {
    // Skip a paragraph that's just the title (with or without heading markers).
    const stripped = p.replace(/^#{1,6}\s+/, '').trim();
    if (title && stripped === title) continue;
    return cap(stripped, SUMMARY_MAX_CHARS);
  }
  return undefined;
}

function cap(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
