/**
 * Uniform grid over node positions, for picking the node under the pointer without
 * scanning all of them. Built by counting sort in O(n); rebuild when positions change.
 */
export class PointGrid {
  private cell = 1;
  private x0 = 0;
  private y0 = 0;
  private cols = 1;
  private rows = 1;
  private start = new Uint32Array(2);
  private items = new Int32Array(0);
  private pos: Float32Array = new Float32Array(0);

  build(pos: Float32Array, n: number, visible: Uint8Array): void {
    this.pos = pos;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (!visible[i]) continue;
      const x = pos[2 * i] as number;
      const y = pos[2 * i + 1] as number;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      count++;
    }
    if (count === 0) {
      this.cols = 1;
      this.rows = 1;
      this.start = new Uint32Array(2);
      this.items = new Int32Array(0);
      return;
    }
    const w = Math.max(maxX - minX, 1);
    const h = Math.max(maxY - minY, 1);
    // About two points per cell on average, capped so a degenerate layout cannot blow memory.
    this.cell = Math.max(Math.sqrt((w * h) / Math.max(count / 2, 1)), Math.max(w, h) / 1024, 1e-3);
    this.x0 = minX;
    this.y0 = minY;
    this.cols = Math.min(1024, Math.floor(w / this.cell) + 1);
    this.rows = Math.min(1024, Math.floor(h / this.cell) + 1);
    const cells = this.cols * this.rows;
    const start = new Uint32Array(cells + 1);
    const of = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      if (!visible[i]) continue;
      const c = this.cellOf(pos[2 * i] as number, pos[2 * i + 1] as number);
      of[i] = c;
      start[c + 1]++;
    }
    for (let c = 0; c < cells; c++) start[c + 1] = (start[c + 1] as number) + (start[c] as number);
    const fill = start.slice(0, cells);
    const items = new Int32Array(count);
    for (let i = 0; i < n; i++) {
      const c = of[i] as number;
      if (c >= 0) items[(fill[c] as number)++] = i;
    }
    this.start = start;
    this.items = items;
  }

  private cellOf(x: number, y: number): number {
    const cx = Math.min(this.cols - 1, Math.max(0, Math.floor((x - this.x0) / this.cell)));
    const cy = Math.min(this.rows - 1, Math.max(0, Math.floor((y - this.y0) / this.cell)));
    return cy * this.cols + cx;
  }

  /**
   * Nearest node to (x, y) within `reach` world units that also passes `accept(i, d2)`.
   * -1 when none. `accept` lets the caller apply a per-node radius.
   */
  nearest(x: number, y: number, reach: number, accept: (i: number, d2: number) => boolean): number {
    if (this.items.length === 0) return -1;
    const cx0 = Math.max(0, Math.floor((x - reach - this.x0) / this.cell));
    const cx1 = Math.min(this.cols - 1, Math.floor((x + reach - this.x0) / this.cell));
    const cy0 = Math.max(0, Math.floor((y - reach - this.y0) / this.cell));
    const cy1 = Math.min(this.rows - 1, Math.floor((y + reach - this.y0) / this.cell));
    let best = -1;
    let bestD = Number.POSITIVE_INFINITY;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = cy * this.cols + cx;
        for (let k = this.start[c] as number; k < (this.start[c + 1] as number); k++) {
          const i = this.items[k] as number;
          const dx = (this.pos[2 * i] as number) - x;
          const dy = (this.pos[2 * i + 1] as number) - y;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD && accept(i, d2)) {
            best = i;
            bestD = d2;
          }
        }
      }
    }
    return best;
  }
}
