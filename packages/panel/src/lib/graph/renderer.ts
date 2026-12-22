import { type Obstacle, placeLabels } from './labels';
import { EDGE } from './expand';
import { type Scene, BASE_RADIUS, groupShade } from './scene';
import { PointGrid } from './spatial';

export interface Palette {
  fg: string;
  muted: string;
  faint: string;
  line: string;
  surface: string;
  dark: boolean;
}

export interface View {
  x: number;
  y: number;
  k: number;
}

export interface DrawState {
  pos: Float32Array;
  visible: Uint8Array;
  view: View;
  /** Node under the pointer, or -1. */
  hover: number;
  /** Nodes matching the search box (bold ring); empty = no search. */
  matches: ReadonlySet<number>;
  /** Nodes to ring and always label without dimming the rest, e.g. the item being read. */
  marked?: ReadonlySet<number>;
  /** Folder to emphasise from the legend, or -1. */
  focusGroup: number;
  /** Colour nodes by folder instead of one ink. */
  colourByGroup: boolean;
}

/**
 * Below this many on-screen pixels of radius a node is drawn as a square, which is one
 * `fillRect` instead of a path with an arc: the difference only shows above ~10k nodes.
 */
const SQUARE_BELOW_PX = 2.2;
/** Edges are thinned once more than this many are on screen. */
const EDGE_BUDGET = 60000;
const LABEL_BUDGET = 90;
/** Dots a label is checked against. Beyond this, extra dots are too small to be confused with. */
const OBSTACLE_BUDGET = 6000;

export interface FrameStats {
  nodes: number;
  edges: number;
  labels: number;
  ms: number;
}

/**
 * Canvas 2D renderer. It owns no state of its own beyond the cached palette and the
 * picking grid: positions, visibility and the view come in through `draw`, so the page
 * can redraw on demand (layout tick, pan, zoom, hover) and sit idle otherwise.
 */
export class GraphRenderer {
  private readonly ctx: CanvasRenderingContext2D;
  private dpr = 1;
  w = 0;
  h = 0;
  private readonly grid = new PointGrid();
  private gridFor: Float32Array | undefined;
  private gridVisible: Uint8Array | undefined;
  private gridStamp = -1;
  private labelWidth = new Map<string, number>();
  private shadeCache: { dark: boolean; list: string[] } | undefined;
  /** Last frame's cost, for the on-page counter and the benchmark. */
  stats: FrameStats = { nodes: 0, edges: 0, labels: 0, ms: 0 };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly scene: Scene,
    private readonly palette: Palette,
  ) {
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('2d canvas unavailable');
    this.ctx = ctx;
  }

  /** One CSS colour per folder rank, computed once per theme instead of once per node per frame. */
  private shades(dark: boolean): string[] {
    if (this.shadeCache?.dark !== dark) {
      const total = this.scene.groupNames.length;
      this.shadeCache = {
        dark,
        list: Array.from({ length: Math.max(total, 1) }, (_, g) => groupShade(g, total, dark)),
      };
    }
    return this.shadeCache.list;
  }

  resize(w: number, h: number): void {
    this.dpr = window.devicePixelRatio || 1;
    this.w = w;
    this.h = h;
    this.canvas.width = Math.max(1, Math.round(w * this.dpr));
    this.canvas.height = Math.max(1, Math.round(h * this.dpr));
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
  }

  toWorld(px: number, py: number, v: View): { x: number; y: number } {
    return { x: (px - this.w / 2 - v.x) / v.k, y: (py - this.h / 2 - v.y) / v.k };
  }

  /** Node under a screen point, using a grid rebuilt only when positions changed. */
  pick(px: number, py: number, st: DrawState, stamp: number): number {
    // Rebuilt when positions moved or when the visibility mask changed (a filter toggled).
    if (this.gridFor !== st.pos || this.gridVisible !== st.visible || this.gridStamp !== stamp) {
      this.grid.build(st.pos, this.scene.n, st.visible);
      this.gridFor = st.pos;
      this.gridVisible = st.visible;
      this.gridStamp = stamp;
    }
    const p = this.toWorld(px, py, st.view);
    const slack = 4 / st.view.k;
    const reach = this.scene.maxRadius + slack;
    return this.grid.nearest(p.x, p.y, reach, (i, d2) => {
      const r = (this.scene.radius[i] as number) + slack;
      return d2 <= r * r;
    });
  }

  draw(st: DrawState): void {
    const t0 = performance.now();
    const { ctx, scene: s } = this;
    const pal = this.palette;
    const { pos, visible, view, hover } = st;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);

    // Visible world rectangle, with a margin so lines entering from outside are kept.
    const cx = this.w / 2 + view.x;
    const cy = this.h / 2 + view.y;
    const pad = 24 / view.k;
    const wx0 = (0 - cx) / view.k - pad;
    const wx1 = (this.w - cx) / view.k + pad;
    const wy0 = (0 - cy) / view.k - pad;
    const wy1 = (this.h - cy) / view.k + pad;
    const inView = (i: number): boolean => {
      const x = pos[2 * i] as number;
      const y = pos[2 * i + 1] as number;
      return x >= wx0 && x <= wx1 && y >= wy0 && y <= wy1;
    };

    const searching = st.matches.size > 0;
    const focused = hover >= 0;
    // The hovered node and its neighbours, as a set so each lookup is O(1) however big the hub.
    let nb: Set<number> | undefined;
    if (focused) {
      nb = new Set<number>([hover]);
      for (let k = s.adjStart[hover] as number; k < (s.adjStart[hover + 1] as number); k++)
        nb.add(s.adj[k] as number);
    }
    // What stays at full strength: the hovered neighbourhood, search matches, or one folder.
    const isLit = (i: number): boolean => {
      if (nb) return nb.has(i);
      if (searching) return st.matches.has(i);
      if (st.focusGroup >= 0) return s.group[i] === st.focusGroup;
      return true;
    };
    const dimming = focused || searching || st.focusGroup >= 0;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(view.k, view.k);

    // ---- edges: batched by strength so state changes stay at three per frame -----------
    const m = s.edges.length >> 1;
    const edgeIdx: number[] = [];
    for (let e = 0; e < m; e++) {
      const a = s.edges[2 * e] as number;
      const b = s.edges[2 * e + 1] as number;
      if (!visible[a] || !visible[b]) continue;
      // Keep an edge when either end is on screen; both-off-screen edges can still cross
      // the view, but are skipped as a deliberate approximation at high counts.
      if (inView(a) || inView(b)) edgeIdx.push(e);
    }
    const stride = edgeIdx.length > EDGE_BUDGET ? Math.ceil(edgeIdx.length / EDGE_BUDGET) : 1;
    let drawnEdges = 0;
    const strokeEdges = (
      pick: (a: number, b: number, e: number) => boolean,
      style: string,
      alpha: number,
      width: number,
    ) => {
      ctx.beginPath();
      for (let q = 0; q < edgeIdx.length; q += stride) {
        const e = edgeIdx[q] as number;
        const a = s.edges[2 * e] as number;
        const b = s.edges[2 * e + 1] as number;
        if (!pick(a, b, e)) continue;
        ctx.moveTo(pos[2 * a] as number, pos[2 * a + 1] as number);
        ctx.lineTo(pos[2 * b] as number, pos[2 * b + 1] as number);
        drawnEdges++;
      }
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = style;
      ctx.lineWidth = width / view.k;
      ctx.stroke();
    };
    if (focused && nb) {
      strokeEdges((a, b) => a !== hover && b !== hover, pal.line, 0.12, 1);
      strokeEdges((a, b) => a === hover || b === hover, pal.fg, 0.9, 1.4);
    } else if (dimming) {
      strokeEdges((a, b) => !(isLit(a) && isLit(b)), pal.line, 0.12, 1);
      strokeEdges((a, b) => isLit(a) && isLit(b), pal.muted, 0.7, 1);
    } else {
      // Thousands of overlapping lines at one opacity turn into a flat grey wash. Fade them as
      // they pile up so dense regions stay readable and sparse ones keep full strength.
      const crowd = Math.min(
        1,
        Math.max(0.12, Math.sqrt(2500 / Math.max(edgeIdx.length / stride, 1))),
      );
      // Links are what people wrote; the structure inside an opened document is quieter.
      strokeEdges(
        (_a, _b, e) => s.edgeKind[e] === EDGE.link,
        pal.line,
        (pal.dark ? 0.55 : 0.8) * crowd,
        1,
      );
      strokeEdges((_a, _b, e) => s.edgeKind[e] !== EDGE.link, pal.faint, 0.55, 0.8);
    }

    // ---- nodes: bucket by draw style, then one pass per bucket --------------------------
    // Key = kind (2 bits) | draft (1) | lit (1) | folder shade (rest): a small integer, so
    // bucketing 50k nodes allocates no strings.
    const shades = this.shades(pal.dark);
    const buckets = new Map<number, number[]>();
    let drawnNodes = 0;
    for (let i = 0; i < s.n; i++) {
      if (!visible[i] || !inView(i)) continue;
      drawnNodes++;
      const kind = s.kind[i] as number;
      const inked = kind === 0 || kind === 3;
      const shade =
        st.colourByGroup && inked ? Math.min(s.group[i] as number, shades.length - 1) + 1 : 0;
      // Bit 2: draft for notes and blocks, openable for a collapsed document.
      const flag = inked ? (s.draft[i] ? 1 : 0) : kind === 1 && s.expandable[i] ? 1 : 0;
      const key = kind | (flag << 2) | ((isLit(i) ? 1 : 0) << 3) | (shade << 4);
      const list = buckets.get(key);
      if (list) list.push(i);
      else buckets.set(key, [i]);
    }
    for (const [key, list] of buckets) {
      const kind = key & 3;
      const flag = (key >> 2) & 1;
      const litNode = (key >> 3) & 1;
      const shade = key >> 4;
      ctx.globalAlpha = litNode === 1 || !dimming ? 1 : 0.16;
      if (kind === 0 || kind === 3) {
        ctx.fillStyle = flag ? pal.faint : shade > 0 ? (shades[shade - 1] as string) : pal.fg;
        // A block is a square, so it never reads as a note or a document at a glance.
        this.fillPoints(list, pos, view, false, kind === 3);
      } else {
        ctx.fillStyle = pal.surface;
        ctx.strokeStyle = kind === 1 ? pal.fg : pal.faint;
        ctx.lineWidth = (kind === 1 && flag ? 2.2 : 1.6) / view.k;
        ctx.setLineDash(kind === 2 ? [3 / view.k, 3 / view.k] : []);
        this.fillPoints(list, pos, view, true);
        ctx.setLineDash([]);
        if (kind === 1 && flag) {
          // A dot inside the ring: this document has blocks you can open.
          ctx.fillStyle = pal.fg;
          ctx.beginPath();
          for (const i of list) {
            const x = pos[2 * i] as number;
            const y = pos[2 * i + 1] as number;
            const r = (s.radius[i] as number) * 0.32;
            ctx.moveTo(x + r, y);
            ctx.arc(x, y, r, 0, Math.PI * 2);
          }
          ctx.fill();
        }
      }
    }

    // The item being read is ringed, and nothing else is dimmed on its account.
    if (st.marked && st.marked.size > 0) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = pal.fg;
      ctx.lineWidth = 2 / view.k;
      ctx.beginPath();
      for (const i of st.marked) {
        if (!visible[i]) continue;
        const r = (s.radius[i] as number) + 4 / view.k;
        ctx.moveTo((pos[2 * i] as number) + r, pos[2 * i + 1] as number);
        ctx.arc(pos[2 * i] as number, pos[2 * i + 1] as number, r, 0, Math.PI * 2);
      }
      ctx.stroke();
    }
    // Search matches get a ring so they read at a glance even when tiny.
    if (searching) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = pal.fg;
      ctx.lineWidth = 2 / view.k;
      ctx.beginPath();
      for (const i of st.matches) {
        if (!visible[i] || !inView(i)) continue;
        const r = (s.radius[i] as number) + 4 / view.k;
        ctx.moveTo((pos[2 * i] as number) + r, pos[2 * i + 1] as number);
        ctx.arc(pos[2 * i] as number, pos[2 * i + 1] as number, r, 0, Math.PI * 2);
      }
      ctx.stroke();
    }
    if (hover >= 0 && visible[hover]) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = pal.fg;
      ctx.lineWidth = 2 / view.k;
      ctx.beginPath();
      const r = (s.radius[hover] as number) + 3 / view.k;
      ctx.arc(pos[2 * hover] as number, pos[2 * hover + 1] as number, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // ---- labels: screen space, collision-free, capped -----------------------------------
    ctx.globalAlpha = 1;
    const labels = this.labels(st, isLit, dimming, inView, cx, cy);
    ctx.font = '12px "Inter Variable", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const l of labels) {
      const text = this.clip(s.titles[l.i] as string);
      ctx.fillStyle = l.i === hover ? pal.fg : pal.muted;
      ctx.fillText(text, l.x, l.y);
    }

    this.stats = {
      nodes: drawnNodes,
      edges: drawnEdges,
      labels: labels.length,
      ms: performance.now() - t0,
    };
  }

  /** One path per bucket; tiny nodes become squares so the path stays cheap. */
  private fillPoints(
    list: number[],
    pos: Float32Array,
    view: View,
    ring: boolean,
    square = false,
  ): void {
    const { ctx, scene: s } = this;
    const tiny = BASE_RADIUS * view.k < SQUARE_BELOW_PX;
    if (tiny && !ring) {
      // Far zoom: a node is a pixel or two. Per-node `fillRect` in world space costs a canvas
      // call and a sub-pixel blend each (71% of a 50k-node frame in the profile), so snap to
      // whole screen pixels and fill every square in one path.
      const side = Math.max(1, Math.round(BASE_RADIUS * view.k * 2));
      const cx = this.w / 2 + view.x;
      const cy = this.h / 2 + view.y;
      ctx.save();
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.beginPath();
      for (const i of list) {
        ctx.rect(
          Math.round(cx + (pos[2 * i] as number) * view.k - side / 2),
          Math.round(cy + (pos[2 * i + 1] as number) * view.k - side / 2),
          side,
          side,
        );
      }
      ctx.fill();
      ctx.restore();
      return;
    }
    ctx.beginPath();
    for (const i of list) {
      const x = pos[2 * i] as number;
      const y = pos[2 * i + 1] as number;
      const r = s.radius[i] as number;
      if (square) {
        ctx.rect(x - r, y - r, r * 2, r * 2);
      } else {
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, Math.PI * 2);
      }
    }
    ctx.fill();
    if (ring) ctx.stroke();
  }

  private labels(
    st: DrawState,
    isLit: (i: number) => boolean,
    dimming: boolean,
    inView: (i: number) => boolean,
    cx: number,
    cy: number,
  ) {
    const { scene: s, ctx } = this;
    const { pos, visible, view, hover } = st;
    ctx.font = '12px "Inter Variable", system-ui, sans-serif';
    // Zoomed out, only hubs are worth naming; zoomed in, everything on screen competes.
    // The blocks of an opened document are what the person came to read, so they are named
    // as soon as the view is close enough for the names to fit.
    const minDegree = view.k < 0.5 ? 6 : view.k < 1 ? 3 : view.k < 2 ? 1 : 0;
    const pre: Array<{ i: number; priority: number }> = [];
    for (let i = 0; i < s.n; i++) {
      if (!visible[i] || !inView(i)) continue;
      const deg = s.degree[i] as number;
      const special = i === hover || st.matches.has(i) || !!st.marked?.has(i);
      const block = s.kind[i] === 3;
      if (!special && dimming && !isLit(i)) continue;
      if (!special && (block ? view.k < 0.7 : deg < minDegree)) continue;
      pre.push({ i, priority: (special ? 1e6 : 0) + deg });
    }
    // Only the best few hundred can win a label slot, so only they are measured (measureText
    // is the slow call here), however many nodes passed the cheap filter.
    pre.sort((a, b) => b.priority - a.priority || a.i - b.i);
    const cand: Array<{ i: number; x: number; y: number; r: number; priority: number; w: number }> =
      [];
    for (const { i, priority } of pre.slice(0, LABEL_BUDGET * 6)) {
      cand.push({
        i,
        x: cx + (pos[2 * i] as number) * view.k,
        y: cy + (pos[2 * i + 1] as number) * view.k,
        r: (s.radius[i] as number) * view.k,
        priority,
        w: this.measure(this.clip(s.titles[i] as string)),
      });
    }
    // Every dot on screen is an obstacle, not only the labelled ones: a name must not sit on
    // top of a node that is not named, or it reads as that node's name. Capped, since the
    // far zoom of a huge graph has more dots than a label could ever be confused with.
    const obstacles: Obstacle[] = [];
    for (let i = 0; i < s.n && obstacles.length < OBSTACLE_BUDGET; i++) {
      if (!visible[i] || !inView(i)) continue;
      obstacles.push({
        x: cx + (pos[2 * i] as number) * view.k,
        y: cy + (pos[2 * i + 1] as number) * view.k,
        r: Math.max((s.radius[i] as number) * view.k, 1.5),
      });
    }
    return placeLabels(cand, LABEL_BUDGET, obstacles);
  }

  private clip(t: string): string {
    return t.length > 26 ? `${t.slice(0, 25)}…` : t;
  }

  private measure(t: string): number {
    let w = this.labelWidth.get(t);
    if (w === undefined) {
      w = this.ctx.measureText(t).width;
      if (this.labelWidth.size > 5000) this.labelWidth.clear();
      this.labelWidth.set(t, w);
    }
    return w;
  }
}
