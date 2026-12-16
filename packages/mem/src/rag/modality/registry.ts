import type { Asset, Modality } from '../types.js';
import type { AssetLoader } from './types.js';

/**
 * Registry of `AssetLoader` keyed by `Modality`. Multiple loaders may be
 * registered under the same modality; first match by `canHandle` wins.
 *
 * The registry is intentionally an instance class — applications can build
 * scoped registries for per-pipeline behavior. A shared default instance is
 * exported below for convenience.
 */
export class ModalityRegistry {
  private loaders = new Map<Modality, AssetLoader[]>();

  register<M extends Record<string, unknown>>(loader: AssetLoader<M>): this {
    const bucket = this.loaders.get(loader.modality);
    if (bucket) bucket.push(loader as AssetLoader);
    else this.loaders.set(loader.modality, [loader as AssetLoader]);
    return this;
  }

  resolve(asset: Asset): AssetLoader | undefined {
    const bucket = this.loaders.get(asset.modality);
    if (!bucket) return undefined;
    for (const loader of bucket) {
      if (!loader.canHandle || loader.canHandle(asset)) return loader;
    }
    return undefined;
  }

  modalities(): Modality[] {
    return Array.from(this.loaders.keys());
  }

  clear(): void {
    this.loaders.clear();
  }
}

export const defaultModalityRegistry = new ModalityRegistry();
