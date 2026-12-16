import { readFile } from 'node:fs/promises';
import type { Asset, DocumentInterface } from '../types.js';
import { Document } from '../documents/document.js';
import type { AssetLoader } from './types.js';

/**
 * Image loader. Produces a single Document whose `pageContent` is empty
 * (images carry no native text) and whose metadata records the source.
 * Downstream embedding requires an Embedder that implements `embedAsset` or
 * `embedImage` (a multimodal provider; none ships in-tree).
 *
 * The original bytes are placed in `metadata.assetData` (Buffer) or
 * `metadata.assetUri` so the multimodal ingest pipeline can hand them to
 * the embedder without rereading.
 */
export class ImageLoader implements AssetLoader<Record<string, unknown>> {
  readonly modality = 'image' as const;

  canHandle(asset: Asset): boolean {
    return asset.modality === 'image';
  }

  async *load(asset: Asset): AsyncIterable<DocumentInterface<Record<string, unknown>>> {
    let assetData: Buffer | undefined;
    if (Buffer.isBuffer(asset.data)) {
      assetData = asset.data;
    } else if (typeof asset.data === 'string') {
      // Treat string `data` as a data URL or base64 blob.
      const comma = asset.data.indexOf(',');
      const b64 = comma >= 0 ? asset.data.slice(comma + 1) : asset.data;
      assetData = Buffer.from(b64, 'base64');
    } else if (asset.uri) {
      assetData = await readImage(asset.uri);
    }
    if (!assetData) {
      throw new Error('ImageLoader: asset has neither `data` nor `uri`');
    }
    yield new Document({
      pageContent: '',
      metadata: {
        ...(asset.metadata ?? {}),
        modality: 'image',
        ...(asset.uri ? { source: asset.uri } : {}),
        assetData,
        contentType: detectImageMime(assetData),
      },
    });
  }
}

async function readImage(uri: string): Promise<Buffer> {
  if (uri.startsWith('http://') || uri.startsWith('https://')) {
    const res = await fetch(uri);
    if (!res.ok) throw new Error(`ImageLoader fetch failed (${res.status}): ${uri}`);
    return Buffer.from(await res.arrayBuffer());
  }
  const path = uri.startsWith('file://') ? uri.slice(7) : uri;
  return readFile(path);
}

function detectImageMime(buf: Buffer): string {
  if (buf.length >= 4) {
    const sig = buf.subarray(0, 4).toString('hex');
    if (sig.startsWith('89504e47')) return 'image/png';
    if (sig.startsWith('ffd8ff')) return 'image/jpeg';
    if (sig.startsWith('47494638')) return 'image/gif';
    if (sig.startsWith('52494646')) return 'image/webp';
  }
  return 'application/octet-stream';
}
