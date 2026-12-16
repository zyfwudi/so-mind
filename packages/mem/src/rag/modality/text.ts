import { readFile } from 'node:fs/promises';
import type { Asset, DocumentInterface } from '../types.js';
import { Document } from '../documents/document.js';
import type { AssetLoader } from './types.js';

/**
 * Default loader for the `text` and `markdown` modalities. Accepts inline
 * strings (asset.data), file paths (asset.uri starting with no scheme or
 * file://), or http(s) URLs (uses global fetch).
 */
export class TextLoader implements AssetLoader<Record<string, unknown>> {
  readonly modality = 'text' as const;

  canHandle(asset: Asset): boolean {
    return asset.modality === 'text' || asset.modality === 'markdown';
  }

  async *load(asset: Asset): AsyncIterable<DocumentInterface<Record<string, unknown>>> {
    let content: string;
    if (typeof asset.data === 'string') {
      content = asset.data;
    } else if (Buffer.isBuffer(asset.data)) {
      content = asset.data.toString('utf-8');
    } else if (asset.uri) {
      content = await readResource(asset.uri);
    } else {
      throw new Error('TextLoader: asset has neither `data` nor `uri`');
    }
    yield new Document({
      pageContent: content,
      metadata: {
        ...(asset.metadata ?? {}),
        modality: asset.modality,
        ...(asset.uri ? { source: asset.uri } : {}),
      },
    });
  }
}

async function readResource(uri: string): Promise<string> {
  if (uri.startsWith('http://') || uri.startsWith('https://')) {
    const res = await fetch(uri);
    if (!res.ok) throw new Error(`TextLoader fetch failed (${res.status}): ${uri}`);
    return res.text();
  }
  const path = uri.startsWith('file://') ? uri.slice(7) : uri;
  const buf = await readFile(path);
  return buf.toString('utf-8');
}
