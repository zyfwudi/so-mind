/// <reference lib="webworker" />
import { LayoutRunner, type TickMessage } from './runner';

/**
 * Runs the layout off the main thread. The page sends the graph once, then only small
 * messages (drag, reheat, stop). Positions come back as a transferred Float32Array, one
 * message in flight at a time, so a slow main thread never queues up frames. The state
 * machine lives in `runner.ts`, where it is unit-tested.
 */
export type ToWorker =
  | {
      type: 'init';
      n: number;
      edges: Int32Array;
      pos?: Float32Array;
      alpha?: number;
      edgeScale?: Float32Array;
    }
  | { type: 'ack' }
  | { type: 'pin'; i: number; x: number; y: number }
  | { type: 'unpin'; i: number }
  | { type: 'reheat'; alpha: number }
  | { type: 'stop' };

export type FromWorker = TickMessage;

declare const self: DedicatedWorkerGlobalScope;

const runner = new LayoutRunner(
  (m, transfer) => self.postMessage(m satisfies FromWorker, transfer),
  (fn) => setTimeout(fn, 0),
);

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  switch (m.type) {
    case 'init':
      runner.init(m.n, m.edges, m.pos, m.alpha, m.edgeScale);
      break;
    case 'ack':
      runner.ack();
      break;
    case 'pin':
      runner.pin(m.i, m.x, m.y);
      break;
    case 'unpin':
      runner.unpin(m.i);
      break;
    case 'reheat':
      runner.reheat(m.alpha);
      break;
    case 'stop':
      runner.stop();
      break;
  }
};
