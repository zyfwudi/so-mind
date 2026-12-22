import type { FromWorker, ToWorker } from './worker';

export interface LayoutTick {
  pos: Float32Array;
  settled: boolean;
  alpha: number;
  ticks: number;
}

/**
 * Main-thread handle on the layout worker. `onTick` gets fresh positions; the previous
 * buffer is handed back to the worker once the page is done with it, so there is one
 * allocation-free round trip per frame at most.
 */
export class LayoutClient {
  private readonly worker: Worker;
  private onTick: (t: LayoutTick) => void = () => {};

  constructor() {
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => {
      this.onTick(e.data);
      this.worker.postMessage({ type: 'ack' } satisfies ToWorker);
    };
  }

  listen(cb: (t: LayoutTick) => void): void {
    this.onTick = cb;
  }

  init(
    n: number,
    edges: Int32Array,
    pos?: Float32Array,
    alpha?: number,
    edgeScale?: Float32Array,
  ): void {
    const copy = new Int32Array(edges);
    const posCopy = pos ? new Float32Array(pos) : undefined;
    const scaleCopy = edgeScale ? new Float32Array(edgeScale) : undefined;
    const msg: ToWorker = {
      type: 'init',
      n,
      edges: copy,
      ...(posCopy ? { pos: posCopy } : {}),
      ...(alpha !== undefined ? { alpha } : {}),
      ...(scaleCopy ? { edgeScale: scaleCopy } : {}),
    };
    this.worker.postMessage(msg, [
      copy.buffer,
      ...(posCopy ? [posCopy.buffer] : []),
      ...(scaleCopy ? [scaleCopy.buffer] : []),
    ]);
  }

  pin(i: number, x: number, y: number): void {
    this.worker.postMessage({ type: 'pin', i, x, y } satisfies ToWorker);
  }

  unpin(i: number): void {
    this.worker.postMessage({ type: 'unpin', i } satisfies ToWorker);
  }

  reheat(alpha = 0.4): void {
    this.worker.postMessage({ type: 'reheat', alpha } satisfies ToWorker);
  }

  dispose(): void {
    this.worker.postMessage({ type: 'stop' } satisfies ToWorker);
    this.worker.terminate();
  }
}
