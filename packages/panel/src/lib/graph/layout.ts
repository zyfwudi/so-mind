/**
 * Force-directed layout for the graph page. Pure typed-array code with no DOM, so the
 * same engine runs in a Web Worker in the app and directly in unit tests / benchmarks.
 *
 * Repulsion uses a Barnes-Hut quadtree (O(n log n) per tick instead of O(n²)); links are
 * springs weighted by degree (hubs move less, as in d3-force); a weak pull to the origin
 * keeps disconnected pieces together. Positions are interleaved `[x0, y0, x1, y1, ...]`.
 */

export interface LayoutParams {
  /** Distance a link settles at, in world units. */
  linkDistance: number;
  /** Repulsion strength between nodes (force ~ charge * mass / distance). */
  charge: number;
  /** Pull toward the origin. */
  gravity: number;
  /** Fraction of velocity lost per tick. */
  velocityDecay: number;
  /** Barnes-Hut opening angle: larger is faster and rougher. */
  theta: number;
  /** Layout is settled once alpha cools below this. */
  alphaMin: number;
  /** Ticks for alpha to cool from 1 to `alphaMin`. */
  cooling: number;
}

export const DEFAULT_PARAMS: LayoutParams = {
  linkDistance: 62,
  charge: 70,
  gravity: 0.035,
  velocityDecay: 0.45,
  theta: 0.9,
  alphaMin: 0.002,
  cooling: 300,
};

/** Fewer, rougher ticks for big graphs: the picture matters more than the last pixel. */
export function paramsFor(n: number): LayoutParams {
  if (n > 30_000) return { ...DEFAULT_PARAMS, theta: 1.25, cooling: 140, gravity: 0.02 };
  if (n > 8_000) return { ...DEFAULT_PARAMS, theta: 1.1, cooling: 200, gravity: 0.025 };
  if (n > 1_500) return { ...DEFAULT_PARAMS, cooling: 260, gravity: 0.03 };
  return DEFAULT_PARAMS;
}

const EMPTY = -1;
const INTERNAL = -2;
const NONE = -1;
const MAX_DEPTH = 48;
const MAX_STEP = 60;

/** Deterministic value in [-0.5, 0.5) used to separate coincident nodes. */
const nudge = (a: number, b: number): number =>
  ((Math.imul(a ^ (b << 7), 2654435761) >>> 8) & 1023) / 1024 - 0.5;

/**
 * Array-backed quadtree. Every node is a leaf holding one body or an internal node with
 * up to four children; `mass` / `sx` / `sy` are the totals of its subtree, so the centre
 * of mass is `sx / mass`. Rebuilt every tick; storage is reused between ticks.
 */
export class QuadTree {
  private cap = 0;
  private count = 0;
  private x0 = new Float32Array(0);
  private y0 = new Float32Array(0);
  private size = new Float32Array(0);
  private mass = new Float64Array(0);
  private sx = new Float64Array(0);
  private sy = new Float64Array(0);
  private body = new Int32Array(0);
  private kids = new Int32Array(0);
  private readonly stack = new Int32Array(512);
  private pos: Float32Array<ArrayBufferLike> = new Float32Array(0);
  private m: Float32Array<ArrayBufferLike> = new Float32Array(0);
  /** Result of the last `accumulate`. */
  fx = 0;
  fy = 0;

  build(pos: Float32Array, mass: Float32Array, n: number): void {
    this.pos = pos;
    this.m = mass;
    this.count = 0;
    if (n === 0) return;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < n; i++) {
      const x = pos[2 * i] as number;
      const y = pos[2 * i + 1] as number;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    this.reserve(3 * n + 16);
    this.alloc(minX, minY, Math.max(maxX - minX, maxY - minY, 1) * 1.001);
    for (let i = 0; i < n; i++) this.insert(i);
  }

  private reserve(min: number): void {
    if (this.cap >= min) return;
    const cap = Math.max(min, this.cap * 2);
    const f32 = (a: Float32Array) => {
      const b = new Float32Array(cap);
      b.set(a);
      return b;
    };
    const f64 = (a: Float64Array) => {
      const b = new Float64Array(cap);
      b.set(a);
      return b;
    };
    this.x0 = f32(this.x0);
    this.y0 = f32(this.y0);
    this.size = f32(this.size);
    this.mass = f64(this.mass);
    this.sx = f64(this.sx);
    this.sy = f64(this.sy);
    const body = new Int32Array(cap);
    body.set(this.body);
    this.body = body;
    const kids = new Int32Array(cap * 4);
    kids.set(this.kids);
    this.kids = kids;
    this.cap = cap;
  }

  private alloc(x0: number, y0: number, size: number): number {
    if (this.count === this.cap) this.reserve(this.cap + 1);
    const c = this.count++;
    this.x0[c] = x0;
    this.y0[c] = y0;
    this.size[c] = size;
    this.mass[c] = 0;
    this.sx[c] = 0;
    this.sy[c] = 0;
    this.body[c] = EMPTY;
    const k = c * 4;
    this.kids[k] = NONE;
    this.kids[k + 1] = NONE;
    this.kids[k + 2] = NONE;
    this.kids[k + 3] = NONE;
    return c;
  }

  private child(node: number, x: number, y: number): number {
    const half = (this.size[node] as number) * 0.5;
    const mx = (this.x0[node] as number) + half;
    const my = (this.y0[node] as number) + half;
    const q = (x >= mx ? 1 : 0) | (y >= my ? 2 : 0);
    const slot = node * 4 + q;
    let c = this.kids[slot] as number;
    if (c === NONE) {
      c = this.alloc(
        q & 1 ? mx : (this.x0[node] as number),
        q & 2 ? my : (this.y0[node] as number),
        half,
      );
      this.kids[slot] = c;
    }
    return c;
  }

  private insert(i: number): void {
    const pos = this.pos;
    const px = pos[2 * i] as number;
    const py = pos[2 * i + 1] as number;
    const pm = this.m[i] as number;
    let node = 0;
    let depth = 0;
    for (;;) {
      this.mass[node] += pm;
      this.sx[node] += px * pm;
      this.sy[node] += py * pm;
      const b = this.body[node] as number;
      if (b === EMPTY) {
        this.body[node] = i;
        return;
      }
      if (b >= 0) {
        const bx = pos[2 * b] as number;
        const by = pos[2 * b + 1] as number;
        // Exactly coincident bodies share a leaf instead of subdividing forever.
        if (depth >= MAX_DEPTH || (bx === px && by === py)) return;
        this.body[node] = INTERNAL;
        const c = this.child(node, bx, by);
        const bm = this.m[b] as number;
        this.mass[c] = bm;
        this.sx[c] = bx * bm;
        this.sy[c] = by * bm;
        this.body[c] = b;
      }
      node = this.child(node, px, py);
      depth++;
    }
  }

  /**
   * Repulsion on body `i` at (px, py), summed over the tree, in `fx` / `fy`. A cell is
   * treated as one body when `size / distance < theta`; otherwise it is opened.
   */
  accumulate(i: number, px: number, py: number, theta2: number): void {
    let fx = 0;
    let fy = 0;
    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;
    while (sp > 0) {
      const node = stack[--sp] as number;
      const m = this.mass[node] as number;
      if (m === 0) continue;
      let dx = px - (this.sx[node] as number) / m;
      let dy = py - (this.sy[node] as number) / m;
      let l = dx * dx + dy * dy;
      const b = this.body[node] as number;
      if (b >= 0) {
        if (b === i) continue;
      } else {
        const s = this.size[node] as number;
        if (s * s >= theta2 * l) {
          const base = node * 4;
          for (let q = 0; q < 4; q++) {
            const c = this.kids[base + q] as number;
            if (c !== NONE) stack[sp++] = c;
          }
          continue;
        }
      }
      if (l < 1) {
        if (dx === 0 && dy === 0) {
          dx = nudge(i, node);
          dy = nudge(node, i);
        }
        l = 1;
      }
      const w = m / l;
      fx += dx * w;
      fy += dy * w;
    }
    this.fx = fx;
    this.fy = fy;
  }
}

export interface LayoutInit {
  n: number;
  /** Flat link list `[a0, b0, a1, b1, ...]` of node indexes. */
  edges: Int32Array;
  /** Starting positions; copied. Omit to spread on a spiral. */
  pos?: Float32Array;
  /** Starting temperature. 1 = lay out from scratch, small = just settle new nodes. */
  alpha?: number;
  /** Per-link multiplier on `linkDistance` (1 = default), so some links hold their ends closer. */
  edgeScale?: Float32Array;
  params?: Partial<LayoutParams>;
}

export class ForceLayout {
  readonly n: number;
  readonly pos: Float32Array;
  readonly vel: Float32Array;
  readonly pinned: Uint8Array;
  alpha: number;
  ticks = 0;
  private readonly edges: Int32Array;
  private readonly mass: Float32Array;
  private readonly strength: Float32Array;
  private readonly rest: Float32Array;
  private readonly bias: Float32Array;
  private readonly tree = new QuadTree();
  private readonly p: LayoutParams;
  private readonly alphaDecay: number;

  constructor(init: LayoutInit) {
    this.n = init.n;
    this.p = { ...paramsFor(init.n), ...init.params };
    this.alpha = init.alpha ?? 1;
    this.alphaDecay = 1 - this.p.alphaMin ** (1 / this.p.cooling);
    this.edges = init.edges;
    this.pos = new Float32Array(init.n * 2);
    this.vel = new Float32Array(init.n * 2);
    this.pinned = new Uint8Array(init.n);
    if (init.pos) this.pos.set(init.pos.subarray(0, init.n * 2));
    else spiral(this.pos, init.n, this.p.linkDistance);

    const deg = new Uint32Array(init.n);
    const m = init.edges.length >> 1;
    for (let e = 0; e < m; e++) {
      deg[init.edges[2 * e] as number]++;
      deg[init.edges[2 * e + 1] as number]++;
    }
    this.mass = new Float32Array(init.n);
    // A hub repels more than a leaf, but sub-linearly, so it does not blow the layout apart.
    for (let i = 0; i < init.n; i++) this.mass[i] = 1 + 0.4 * Math.sqrt(deg[i] as number);
    this.strength = new Float32Array(m);
    this.rest = new Float32Array(m);
    for (let e = 0; e < m; e++) this.rest[e] = this.p.linkDistance * (init.edgeScale?.[e] ?? 1);
    this.bias = new Float32Array(m);
    for (let e = 0; e < m; e++) {
      const da = deg[init.edges[2 * e] as number] as number;
      const db = deg[init.edges[2 * e + 1] as number] as number;
      this.strength[e] = 1 / Math.max(1, Math.min(da, db));
      this.bias[e] = da / Math.max(1, da + db);
    }
  }

  get settled(): boolean {
    return this.alpha < this.p.alphaMin;
  }

  /** Warm the layout up again, e.g. after a node was dragged. */
  reheat(alpha = 0.3): void {
    if (this.alpha < alpha) this.alpha = alpha;
  }

  pin(i: number, x: number, y: number): void {
    this.pinned[i] = 1;
    this.pos[2 * i] = x;
    this.pos[2 * i + 1] = y;
    this.vel[2 * i] = 0;
    this.vel[2 * i + 1] = 0;
  }

  unpin(i: number): void {
    this.pinned[i] = 0;
  }

  /** One tick. Returns the kinetic energy, which falls toward 0 as the layout settles. */
  step(): number {
    const { n, pos, vel, pinned, p, alpha } = this;
    this.tree.build(pos, this.mass, n);
    const theta2 = p.theta * p.theta;
    const k = p.charge * alpha;
    for (let i = 0; i < n; i++) {
      this.tree.accumulate(i, pos[2 * i] as number, pos[2 * i + 1] as number, theta2);
      vel[2 * i] += this.tree.fx * k;
      vel[2 * i + 1] += this.tree.fy * k;
    }

    const edges = this.edges;
    const m = edges.length >> 1;
    for (let e = 0; e < m; e++) {
      const a = edges[2 * e] as number;
      const b = edges[2 * e + 1] as number;
      let dx =
        (pos[2 * b] as number) +
        (vel[2 * b] as number) -
        (pos[2 * a] as number) -
        (vel[2 * a] as number);
      let dy =
        (pos[2 * b + 1] as number) +
        (vel[2 * b + 1] as number) -
        (pos[2 * a + 1] as number) -
        (vel[2 * a + 1] as number);
      if (dx === 0 && dy === 0) {
        dx = nudge(a, b);
        dy = nudge(b, a);
      }
      const len = Math.sqrt(dx * dx + dy * dy);
      const f = ((len - (this.rest[e] as number)) / len) * alpha * (this.strength[e] as number);
      dx *= f;
      dy *= f;
      const bias = this.bias[e] as number;
      vel[2 * b] -= dx * bias;
      vel[2 * b + 1] -= dy * bias;
      vel[2 * a] += dx * (1 - bias);
      vel[2 * a + 1] += dy * (1 - bias);
    }

    const g = p.gravity * alpha;
    const keep = 1 - p.velocityDecay;
    let energy = 0;
    for (let i = 0; i < n; i++) {
      if (pinned[i]) {
        vel[2 * i] = 0;
        vel[2 * i + 1] = 0;
        continue;
      }
      let vx = ((vel[2 * i] as number) - (pos[2 * i] as number) * g) * keep;
      let vy = ((vel[2 * i + 1] as number) - (pos[2 * i + 1] as number) * g) * keep;
      if (vx > MAX_STEP) vx = MAX_STEP;
      else if (vx < -MAX_STEP) vx = -MAX_STEP;
      if (vy > MAX_STEP) vy = MAX_STEP;
      else if (vy < -MAX_STEP) vy = -MAX_STEP;
      vel[2 * i] = vx;
      vel[2 * i + 1] = vy;
      pos[2 * i] += vx;
      pos[2 * i + 1] += vy;
      energy += vx * vx + vy * vy;
    }
    this.alpha -= this.alpha * this.alphaDecay;
    this.ticks++;
    return energy;
  }

  /** Run until settled or `maxTicks`. For tests and benchmarks; the app ticks in a worker. */
  settle(maxTicks = 1000): number {
    let t = 0;
    while (!this.settled && t < maxTicks) {
      this.step();
      t++;
    }
    return t;
  }
}

/** Sunflower spiral: a spread start with no two nodes on the same point. */
export function spiral(pos: Float32Array, n: number, spacing: number): void {
  for (let i = 0; i < n; i++) {
    const r = spacing * 0.5 * Math.sqrt(i + 0.5);
    const a = i * 2.399963229728653;
    pos[2 * i] = r * Math.cos(a);
    pos[2 * i + 1] = r * Math.sin(a);
  }
}

/** Reference O(n²) repulsion, used to check the tree against. Same force law as `accumulate`. */
export function bruteRepulsion(
  pos: Float32Array,
  mass: Float32Array,
  n: number,
  out: Float64Array,
): void {
  for (let i = 0; i < n; i++) {
    let fx = 0;
    let fy = 0;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const dx = (pos[2 * i] as number) - (pos[2 * j] as number);
      const dy = (pos[2 * i + 1] as number) - (pos[2 * j + 1] as number);
      const l = Math.max(1, dx * dx + dy * dy);
      const w = (mass[j] as number) / l;
      fx += dx * w;
      fy += dy * w;
    }
    out[2 * i] = fx;
    out[2 * i + 1] = fy;
  }
}
