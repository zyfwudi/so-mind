import { readdir, readFile, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Asset, Modality } from '@so-memory/mem';

/**
 * KnowledgeSource — a protocol-agnostic producer of `Asset`s for the knowledge
 * track. Mirrors the "fetch source → yield documents" seam so `ingestKnowledge`
 * can consume a local directory, a single file, or (later) a remote URL through
 * one interface. Only IO lives here; chunking / embedding / storage are the
 * kernel's job downstream.
 */
export interface KnowledgeSource {
  readonly type: 'local-dir' | 'local-file' | 'url' | 'text';
  /** Yield one `Asset` per document the source contains. */
  scan(): AsyncIterable<Asset>;
}

/** Map a file extension to a loader modality. Unknown → treat as plain text. */
const EXT_MODALITY: Record<string, Modality> = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.txt': 'text',
  '.text': 'text',
  '.pdf': 'pdf',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
};

/** Default extensions a directory scan picks up (markdown-first knowledge). */
export const DEFAULT_KNOWLEDGE_EXTENSIONS = ['.md', '.markdown', '.txt'] as const;

export function modalityForPath(path: string): Modality {
  return EXT_MODALITY[extname(path).toLowerCase()] ?? 'text';
}

export interface LocalDirSourceOptions {
  /** Extensions to include (lowercase, with dot). Default markdown + txt. */
  extensions?: readonly string[];
  /** Recurse into sub-directories. Default true. */
  recursive?: boolean;
}

/**
 * Scan a local directory tree for knowledge files. Each file becomes an `Asset`
 * carrying a `file://` uri (so the kernel's loaders read it) plus a `sourceUri`
 * in metadata for provenance. Silently skips unreadable entries rather than
 * aborting the whole import.
 */
export class LocalDirSource implements KnowledgeSource {
  readonly type = 'local-dir' as const;
  private readonly root: string;
  private readonly extensions: Set<string>;
  private readonly recursive: boolean;

  constructor(dir: string, opts: LocalDirSourceOptions = {}) {
    this.root = resolve(dir);
    this.extensions = new Set(
      (opts.extensions ?? DEFAULT_KNOWLEDGE_EXTENSIONS).map((e) => e.toLowerCase()),
    );
    this.recursive = opts.recursive ?? true;
  }

  async *scan(): AsyncIterable<Asset> {
    yield* this.walk(this.root);
  }

  private async *walk(dir: string): AsyncIterable<Asset> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable dir — skip
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (this.recursive) yield* this.walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!this.extensions.has(extname(entry.name).toLowerCase())) continue;
      yield fileAsset(full);
    }
  }
}

/** A single local file as a knowledge source. */
export class LocalFileSource implements KnowledgeSource {
  readonly type = 'local-file' as const;
  private readonly path: string;

  constructor(path: string) {
    this.path = resolve(path);
  }

  async *scan(): AsyncIterable<Asset> {
    try {
      const s = await stat(this.path);
      if (!s.isFile()) return;
    } catch {
      return;
    }
    yield fileAsset(this.path);
  }
}

/**
 * One in-memory document (pasted / uploaded through the panel). `sourceUri` is
 * `upload:<name>`, so re-ingesting the same name with new content is treated as
 * a new version of it and the old one is superseded, like a re-scanned file.
 */
export class TextSource implements KnowledgeSource {
  readonly type = 'text' as const;

  constructor(
    private readonly name: string,
    private readonly content: string,
    private readonly modality: Modality = 'markdown',
  ) {}

  async *scan(): AsyncIterable<Asset> {
    yield {
      modality: this.modality,
      data: this.content,
      metadata: { sourceUri: `upload:${this.name}` },
    };
  }
}

/**
 * Remote URL source — interface reserved, not implemented in this version.
 * Throws a clear error on use (mirrors the remote vector-store stub pattern) so
 * callers can compile against the contract while the fetcher lands later.
 */
export class UrlSource implements KnowledgeSource {
  readonly type = 'url' as const;
  constructor(private readonly url: string) {}
  scan(): AsyncIterable<Asset> {
    const url = this.url;
    return {
      [Symbol.asyncIterator](): AsyncIterator<Asset> {
        return {
          next(): Promise<IteratorResult<Asset>> {
            return Promise.reject(
              new Error(
                `UrlSource is not implemented yet (url: ${url}). Use LocalDirSource / ` +
                  'LocalFileSource, or fetch the document yourself and pass it via captureDocument.',
              ),
            );
          },
        };
      },
    };
  }
}

/** Build an `Asset` for a local file: modality by extension + provenance uri. */
function fileAsset(path: string): Asset {
  return {
    modality: modalityForPath(path),
    uri: pathToFileURL(path).href,
    metadata: { sourceUri: path },
  };
}

/** Read a local file's text content (utility for content-hash dedup). */
export async function readFileText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}
