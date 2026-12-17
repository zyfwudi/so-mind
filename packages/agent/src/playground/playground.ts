import {
  Document,
  type MemoryTrack,
  type StreamKind,
  TieredMarkdownSplitter,
  readTrack,
  sha256Fingerprint,
} from '@so-memory/mem';
import type { AgentMemory } from '../agent-memory.js';
import { isDegradingEmbedder } from '../embedding/degrade.js';
import type { ManagedMemory } from '../factory.js';
import type {
  PlaygroundArm,
  PlaygroundDocument,
  PlaygroundHit,
  PlaygroundRecallInput,
  PlaygroundRecallResult,
  PlaygroundStatus,
  PlaygroundUploadInput,
} from './types.js';

/** Marks playground-owned rows so the page never lists/deletes anything else in the store. */
const PG_FLAG = 'playground' as const;
const DOC_ID = 'pgDocId' as const;
const DOC_NAME = 'pgDocName' as const;
const CHUNK_INDEX = 'pgChunkIndex' as const;
const CHUNK_COUNT = 'pgChunkCount' as const;
const UPLOADED_AT = 'pgUploadedAt' as const;
const HEADING_PATH = 'pgHeadingPath' as const;

const ALL_ARMS: readonly PlaygroundArm[] = ['vector', 'fts', 'graph_fts', 'graph_expand'];
/** Pool size when each arm runs alone, so a hit outside the top-k still shows its arm rank. */
const ARM_POOL_K = 50;
const DEFAULT_K = 8;
const MAX_K = 50;

type Meta = Record<string, unknown>;

export interface PlaygroundDeps {
  agent: AgentMemory<Meta>;
  managed: ManagedMemory<Meta>;
}

/**
 * Transport-agnostic playground operations over one local SQLite store. The
 * HTTP layer is a thin shell around this; nothing here touches sockets.
 *
 * Uploads are chunked here and each chunk is its own `remember`, rather than
 * going through `captureDocument`: that path writes the vector store only, so
 * in the vectorless lane an uploaded document would be unreachable by FTS. One
 * memory per chunk keeps every arm (vector / fts / graph) live and makes each
 * hit point at a concrete chunk.
 */
export class Playground {
  // Breadcrumb goes into the indexed text so a chunk whose body never names the
  // document's topic (e.g. a bare component table) still matches it in every arm.
  private readonly splitter = new TieredMarkdownSplitter({ prefixHeadingPath: true });

  constructor(readonly deps: PlaygroundDeps) {}

  async status(): Promise<PlaygroundStatus> {
    const docs = await this.listDocuments();
    return {
      vectorEnabled: this.deps.managed.vectorEnabled,
      vectorDegraded: this.vectorDegraded(),
      embedder: this.deps.managed.embedder?.name ?? 'none',
      dimensions: this.deps.managed.embedder?.dimensions ?? 0,
      documents: docs.length,
      chunks: docs.reduce((n, d) => n + d.chunks, 0),
    };
  }

  async upload(input: PlaygroundUploadInput): Promise<PlaygroundDocument> {
    const content = input.content.trim();
    if (!content) throw new PlaygroundError('content is empty');
    const track: MemoryTrack = input.track === 'episodic' ? 'episodic' : 'knowledge';
    const name = input.name.trim().slice(0, 200) || 'untitled';

    // Same content+name+track → same docId, so re-uploading replaces rather than duplicates.
    const docId = sha256Fingerprint(`${track}:${name}:${content}`, 'pgdoc_');
    await this.removeDocument(docId);

    const chunks = (
      await this.splitter.splitDocuments([new Document({ pageContent: content, metadata: {} })])
    ).filter((c) => c.pageContent.trim());
    const uploadedAt = new Date().toISOString();
    for (let i = 0; i < chunks.length; i++) {
      const { headingPath } = chunks[i].metadata;
      await this.deps.agent.remember({
        id: `${docId}:${i}`,
        // `embedContent` = breadcrumb + body; stored as the memory content so FTS
        // indexes the same text the vector arm embeds. Stripped again on recall.
        content: chunks[i].embedContent ?? chunks[i].pageContent,
        metadata: {
          track,
          [PG_FLAG]: true,
          [DOC_ID]: docId,
          [DOC_NAME]: name,
          [CHUNK_INDEX]: i,
          [CHUNK_COUNT]: chunks.length,
          [UPLOADED_AT]: uploadedAt,
          ...(headingPath ? { [HEADING_PATH]: headingPath } : {}),
        },
      });
    }
    return { id: docId, name, track, chunks: chunks.length, chars: content.length, uploadedAt };
  }

  async listDocuments(): Promise<PlaygroundDocument[]> {
    const byDoc = new Map<string, PlaygroundDocument>();
    const { docStore } = this.deps.managed.memory;
    if (!docStore.listAll) return [];
    for await (const [, doc] of docStore.listAll()) {
      const m = doc.metadata as Meta;
      if (m[PG_FLAG] !== true) continue;
      const id = String(m[DOC_ID]);
      const chars = chunkBody(doc.pageContent, m).length;
      const cur = byDoc.get(id);
      if (cur) {
        cur.chars += chars;
        continue;
      }
      byDoc.set(id, {
        id,
        name: String(m[DOC_NAME] ?? ''),
        track: readTrack(m),
        chunks: Number(m[CHUNK_COUNT] ?? 1),
        chars,
        uploadedAt: String(m[UPLOADED_AT] ?? ''),
      });
    }
    return [...byDoc.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  }

  /** Returns the number of chunks removed (0 → unknown id). */
  async removeDocument(docId: string): Promise<number> {
    const { docStore } = this.deps.managed.memory;
    if (!docStore.listAll) return 0;
    const ids: string[] = [];
    for await (const [id, doc] of docStore.listAll()) {
      const m = doc.metadata as Meta;
      if (m[PG_FLAG] === true && m[DOC_ID] === docId) ids.push(id);
    }
    const { rejected } = await this.deps.agent.forget(ids);
    return ids.length - rejected.length;
  }

  async recall(input: PlaygroundRecallInput): Promise<PlaygroundRecallResult> {
    const query = input.query.trim();
    if (!query) throw new PlaygroundError('query is empty');
    const k = Math.min(Math.max(Math.trunc(input.k ?? DEFAULT_K), 1), MAX_K);
    const arms = this.effectiveArms(input.arms);
    const started = performance.now();

    const base = {
      layers: [] as [],
      // Inspection must not bump access counts, or repeated experiments skew ranking.
      readOnly: true,
      // One hit per uploaded chunk: the vector arm indexes sub-chunks of it, and
      // `parent` maps them back so every arm (and every solo run) shares one id.
      expand: 'parent' as const,
      ...(input.tracks && input.tracks.length > 0 ? { tracks: input.tracks } : {}),
    };

    const hits = await this.deps.agent.recall(query, {
      ...base,
      k,
      enable: armSwitch(arms),
      ...(input.weights ? { weights: input.weights } : {}),
      adaptiveFusion: input.adaptiveFusion ?? true,
      explain: true,
      ...(input.ruleExpand ? { ruleExpand: true } : {}),
    });
    // A failure during this very call already retried vectorless; report what ran.
    const ran = this.vectorDegraded() ? arms.filter((a) => a !== 'vector') : arms;

    // Solo rank: run each arm alone over a deeper pool, so a hit an arm ranked
    // outside the fusion pool still shows where that arm put it. In-fusion ranks
    // and RRF terms come from `explain.streams`.
    const armRanks = new Map<string, Partial<Record<PlaygroundArm, number | null>>>();
    if (input.compareArms !== false) {
      for (const arm of ran.filter(isSeedArm)) {
        const solo = await this.deps.agent.recall(query, {
          ...base,
          k: ARM_POOL_K,
          enable: armSwitch([arm]),
        });
        const rankOf = new Map(solo.map((h, i) => [h.id, i + 1]));
        for (const h of hits) {
          const r = armRanks.get(h.id) ?? {};
          r[arm] = rankOf.get(h.id) ?? null;
          armRanks.set(h.id, r);
        }
      }
    }

    const head = hits.find((h) => h.explain?.fuseWeights)?.explain;
    return {
      query,
      arms: ran,
      ...(head?.fuseWeights
        ? {
            fusion: {
              weights: head.fuseWeights,
              ...(head.reasons ? { reasons: head.reasons } : {}),
              ...(head.features ? { features: head.features } : {}),
            },
          }
        : {}),
      tookMs: Math.round(performance.now() - started),
      hits: hits.map((h, i): PlaygroundHit => {
        const m = h.doc.metadata as Meta;
        return {
          id: h.id,
          rank: i + 1,
          score: h.score,
          source: h.source,
          track: readTrack(m),
          ...(m[DOC_ID] ? { docId: String(m[DOC_ID]) } : {}),
          ...(m[DOC_NAME] ? { docName: String(m[DOC_NAME]) } : {}),
          ...(typeof m[CHUNK_INDEX] === 'number' ? { chunkIndex: m[CHUNK_INDEX] as number } : {}),
          ...(typeof m[CHUNK_COUNT] === 'number' ? { chunkCount: m[CHUNK_COUNT] as number } : {}),
          ...(Array.isArray(m[HEADING_PATH]) ? { headingPath: m[HEADING_PATH] as string[] } : {}),
          text: chunkBody(h.doc.pageContent, m),
          tokenCount: h.tokenCount,
          ...(h.explain ? { explain: h.explain } : {}),
          ...(armRanks.has(h.id) ? { armRanks: armRanks.get(h.id) } : {}),
        };
      }),
    };
  }

  /** True while a transport failure has parked the vector arm (see `withDegrade`). */
  private vectorDegraded(): boolean {
    const { embedder } = this.deps.managed;
    return isDegradingEmbedder(embedder) && embedder.degraded;
  }

  /**
   * Requested arms ∩ what the store can run. The vector arm is dropped in the
   * vectorless lane and while it is degraded, so `arms` reports what really ran.
   */
  private effectiveArms(requested: PlaygroundArm[] | undefined): PlaygroundArm[] {
    const wanted = requested && requested.length > 0 ? requested : [...ALL_ARMS];
    const vectorLive = this.deps.managed.vectorEnabled && !this.vectorDegraded();
    const arms = ALL_ARMS.filter((a) => wanted.includes(a) && (a !== 'vector' || vectorLive));
    // graph_expand only widens what the seed arms found, so it cannot run alone.
    if (!arms.some(isSeedArm)) {
      throw new PlaygroundError(
        'no runnable retrieval arm: pick at least one of fts / graph_fts' +
          (vectorLive
            ? ' / vector'
            : this.deps.managed.vectorEnabled
              ? ' (vector is degraded: embedding backend unreachable)'
              : ' (vector is off: no embedder configured)'),
      );
    }
    return arms;
  }
}

/** Chunk text without the indexing-only heading breadcrumb `upload` prepended. */
function chunkBody(content: string, m: Meta): string {
  const path = m[HEADING_PATH];
  if (!Array.isArray(path) || path.length === 0) return content;
  const prefix = `${path.join(' > ')}\n`;
  return content.startsWith(prefix) ? content.slice(prefix.length) : content;
}

/** Arms that produce candidates on their own. `graph_expand` post-expands their output. */
function isSeedArm(arm: PlaygroundArm): boolean {
  return arm !== 'graph_expand';
}

/** All arms explicitly on/off — never rely on the kernel default for an arm the user toggled. */
function armSwitch(on: readonly PlaygroundArm[]): Record<StreamKind, boolean> {
  return {
    ...Object.fromEntries(ALL_ARMS.map((a) => [a, on.includes(a)])),
    // Lessons are L2 memories now, reached through the arms above; the kernel's
    // standalone lesson route has no store behind it in the agent facade.
    lesson: false,
  } as Record<StreamKind, boolean>;
}

/** Caller error (→ HTTP 400), as opposed to an internal failure. */
export class PlaygroundError extends Error {}
