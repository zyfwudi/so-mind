import type { Asset, DocumentInterface, Modality } from '../types.js';

export interface AssetLoader<M extends Record<string, unknown> = Record<string, unknown>> {
  readonly modality: Modality;
  /** Whether this loader can handle the given asset (optional refinement on `modality`). */
  canHandle?(asset: Asset): boolean;
  /**
   * Stream Documents extracted from an asset. Streaming lets large PDFs /
   * videos emit page/chunk Documents incrementally instead of buffering.
   */
  load(asset: Asset): AsyncIterable<DocumentInterface<M>>;
}

export type LoaderTransform<M extends Record<string, unknown> = Record<string, unknown>> = (
  doc: DocumentInterface<M>,
) => DocumentInterface<M> | Promise<DocumentInterface<M>>;

/**
 * Thrown by a loader when its optional peer dependency (e.g. `pdf-parse`) is
 * not installed. Distinct from other load failures so callers can degrade
 * (e.g. fall back to plain text) instead of aborting the capture.
 */
export class MissingLoaderDependencyError extends Error {
  constructor(
    readonly modality: Modality,
    readonly dependency: string,
    readonly installHint: string,
  ) {
    super(`${modality} loader requires the \`${dependency}\` package. ${installHint}`);
    this.name = 'MissingLoaderDependencyError';
  }
}
