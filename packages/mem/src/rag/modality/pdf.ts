import { readFile } from 'node:fs/promises';
import type { Asset, DocumentInterface } from '../types.js';
import { Document } from '../documents/document.js';
import { type AssetLoader, MissingLoaderDependencyError } from './types.js';

interface PdfParseModule {
  default?: PdfParseFn;
  (data: Buffer, opts?: { max?: number }): Promise<{
    text: string;
    numpages: number;
    info?: Record<string, unknown>;
    metadata?: unknown;
  }>;
}
type PdfParseFn = PdfParseModule;

let parsePromise: Promise<PdfParseFn> | null = null;
async function loadParser(): Promise<PdfParseFn> {
  if (parsePromise) return parsePromise;
  parsePromise = (async () => {
    try {
      const mod = (await import('pdf-parse')) as unknown as PdfParseModule;
      return (mod.default ?? mod) as PdfParseFn;
    } catch {
      throw new MissingLoaderDependencyError('pdf', 'pdf-parse', 'Install with: npm i pdf-parse');
    }
  })();
  return parsePromise;
}

export interface PdfLoaderOptions {
  /** Yield one Document per page when true; otherwise a single Document. */
  splitByPage?: boolean;
}

/**
 * PDF loader. Lazy-loads `pdf-parse` so the dependency stays optional.
 * Emits one Document per PDF by default; pass `splitByPage: true` to break
 * the content on `\f` form-feed page separators that pdf-parse inserts.
 */
export class PdfLoader implements AssetLoader<Record<string, unknown>> {
  readonly modality = 'pdf' as const;
  private readonly splitByPage: boolean;

  constructor(opts: PdfLoaderOptions = {}) {
    this.splitByPage = opts.splitByPage ?? false;
  }

  canHandle(asset: Asset): boolean {
    return asset.modality === 'pdf';
  }

  async *load(asset: Asset): AsyncIterable<DocumentInterface<Record<string, unknown>>> {
    const buf = await this.resolve(asset);
    const parse = await loadParser();
    const parsed = await parse(buf);
    const baseMeta = {
      ...(asset.metadata ?? {}),
      modality: 'pdf',
      ...(asset.uri ? { source: asset.uri } : {}),
      numPages: parsed.numpages,
    };
    if (!this.splitByPage) {
      yield new Document({ pageContent: parsed.text, metadata: baseMeta });
      return;
    }
    const pages = parsed.text.split('\f');
    for (let i = 0; i < pages.length; i++) {
      const text = pages[i].trim();
      if (text.length === 0) continue;
      yield new Document({
        pageContent: text,
        metadata: { ...baseMeta, page: i + 1 },
      });
    }
  }

  private async resolve(asset: Asset): Promise<Buffer> {
    if (Buffer.isBuffer(asset.data)) return asset.data;
    if (typeof asset.data === 'string') return Buffer.from(asset.data);
    if (!asset.uri) throw new Error('PdfLoader: asset has neither `data` nor `uri`');
    if (asset.uri.startsWith('http://') || asset.uri.startsWith('https://')) {
      const res = await fetch(asset.uri);
      if (!res.ok) throw new Error(`PdfLoader fetch failed (${res.status}): ${asset.uri}`);
      return Buffer.from(await res.arrayBuffer());
    }
    const path = asset.uri.startsWith('file://') ? asset.uri.slice(7) : asset.uri;
    return readFile(path);
  }
}
