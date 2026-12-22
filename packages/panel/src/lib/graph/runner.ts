import { ForceLayout } from './layout';

export interface TickMessage {
  type: 'tick';
  pos: Float32Array;
  settled: boolean;
  alpha: number;
  ticks: number;
}

/**
 * The worker's state machine, kept free of `self` so it can be tested. It steps the
 * layout in short slices, sends at most one position message at a time (the page acks
 * each), and guarantees the page is eventually told when the layout has settled, even if
 * the settling tick landed while an earlier message was still unacknowledged.
 */
export class LayoutRunner {
  private layout: ForceLayout | undefined;
  private running = false;
  /** A tick message is in flight; hold the next one until the page acks it. */
  private waiting = false;
  /** The last message sent already said "settled". */
  private sentSettled = false;

  constructor(
    private readonly send: (m: TickMessage, transfer: ArrayBuffer[]) => void,
    private readonly schedule: (fn: () => void) => void,
    private readonly now: () => number = () => performance.now(),
    private readonly sliceMs = 12,
  ) {}

  init(
    n: number,
    edges: Int32Array,
    pos?: Float32Array,
    alpha?: number,
    edgeScale?: Float32Array,
  ): void {
    this.layout = new ForceLayout({
      n,
      edges,
      ...(pos ? { pos } : {}),
      ...(alpha !== undefined ? { alpha } : {}),
      ...(edgeScale ? { edgeScale } : {}),
    });
    this.running = false;
    this.waiting = false;
    this.sentSettled = false;
    this.post();
    this.start();
  }

  ack(): void {
    this.waiting = false;
    const l = this.layout;
    if (!l) return;
    if (l.settled) {
      // The settling tick may have happened while the previous message was unacknowledged.
      if (!this.sentSettled) this.post();
    } else {
      this.start();
    }
  }

  pin(i: number, x: number, y: number): void {
    this.layout?.pin(i, x, y);
    this.wake(0.3);
  }

  unpin(i: number): void {
    this.layout?.unpin(i);
  }

  reheat(alpha: number): void {
    this.wake(alpha);
  }

  stop(): void {
    this.running = false;
  }

  private wake(alpha: number): void {
    if (!this.layout) return;
    this.layout.reheat(alpha);
    this.sentSettled = false;
    this.start();
  }

  private start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(() => this.pump());
  }

  private post(): void {
    const l = this.layout;
    if (!l) return;
    const out = new Float32Array(l.pos);
    this.waiting = true;
    this.sentSettled = l.settled;
    this.send({ type: 'tick', pos: out, settled: l.settled, alpha: l.alpha, ticks: l.ticks }, [
      out.buffer,
    ]);
  }

  private pump(): void {
    const l = this.layout;
    if (!l || !this.running) return;
    const t0 = this.now();
    while (!l.settled && this.now() - t0 < this.sliceMs) l.step();
    if (!this.waiting) this.post();
    if (l.settled) {
      this.running = false;
      return;
    }
    this.schedule(() => this.pump());
  }
}
