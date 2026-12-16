export * from './types.js';
export { ModalityRegistry, defaultModalityRegistry } from './registry.js';
export { TextLoader } from './text.js';
export { ImageLoader } from './image.js';
export { PdfLoader, type PdfLoaderOptions } from './pdf.js';

import { defaultModalityRegistry } from './registry.js';
import { ImageLoader } from './image.js';
import { PdfLoader } from './pdf.js';
import { TextLoader } from './text.js';
import type { Asset, DocumentInterface } from '../types.js';
import type { AssetLoader } from './types.js';

const textLoader = new TextLoader();
defaultModalityRegistry.register(textLoader);
// markdown shares the text loader by default — delegate to keep methods.
const markdownAdapter: AssetLoader<Record<string, unknown>> = {
  modality: 'markdown',
  canHandle: (asset: Asset) => asset.modality === 'markdown',
  load: (asset: Asset): AsyncIterable<DocumentInterface<Record<string, unknown>>> => textLoader.load(asset),
};
defaultModalityRegistry.register(markdownAdapter);
defaultModalityRegistry.register(new ImageLoader());
defaultModalityRegistry.register(new PdfLoader());
