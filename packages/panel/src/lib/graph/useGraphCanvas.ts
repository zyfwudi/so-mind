import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { LayoutClient } from './client';
import { edgeScale } from './expand';
import { GraphRenderer, type Palette, type View } from './renderer';
import { type Scene, carryPositions, loadPositions, savePositions, seed } from './scene';

const cssVar = (name: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function readPalette(dark: boolean): Palette {
  return {
    fg: cssVar('--fg'),
    muted: cssVar('--fg-muted'),
    faint: cssVar('--fg-faint'),
    line: cssVar('--border-strong'),
    surface: cssVar('--surface'),
    dark,
  };
}

export interface GraphCanvasInput {
  scene: Scene;
  dark: boolean;
  visible: Uint8Array;
  matches: ReadonlySet<number>;
  /** Ringed and labelled without dimming the rest. */
  marked?: ReadonlySet<number>;
  focusGroup: number;
  colourByFolder: boolean;
  /** A click that did not drag. `alt` is true with Shift held: the other of the two actions. */
  onClick: (i: number, alt: boolean) => void;
  onHover: (i: number) => void;
}

export interface GraphCanvas {
  host: RefObject<HTMLDivElement>;
  canvas: RefObject<HTMLCanvasElement>;
  stats: { nodes: number; edges: number; ms: number; settled: boolean };
  /** Bring one node to the middle of the view, at a readable zoom. */
  fly: (i: number) => void;
}

/**
 * Glue between a scene, the layout worker and the canvas renderer. Everything the canvas
 * needs lives in refs, so a redraw never waits on React; React state is only the small
 * stats line. When the scene changes because a document was opened or closed, surviving
 * nodes keep their positions and the layout only settles what is new.
 */
export function useGraphCanvas(input: GraphCanvasInput): GraphCanvas {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [stats, setStats] = useState({ nodes: 0, edges: 0, ms: 0, settled: false });
  const live = useRef({
    pos: new Float32Array(0) as Float32Array<ArrayBufferLike>,
    view: { x: 0, y: 0, k: 1 } as View,
    hover: -1,
    stamp: 0,
    autoFit: true,
    settled: false,
    scene: undefined as Scene | undefined,
    visible: input.visible,
    matches: input.matches,
    marked: input.marked as ReadonlySet<number> | undefined,
    focusGroup: input.focusGroup,
    colourByFolder: input.colourByFolder,
  });
  live.current.visible = input.visible;
  live.current.matches = input.matches;
  live.current.marked = input.marked;
  live.current.focusGroup = input.focusGroup;
  live.current.colourByFolder = input.colourByFolder;
  const cb = useRef(input);
  cb.current = input;
  const redrawRef = useRef<() => void>(() => {});
  const flyRef = useRef<(i: number) => void>(() => {});
  const fly = useCallback((i: number) => flyRef.current(i), []);

  const { scene, dark } = input;

  // Rebuilt per scene and theme: worker, renderer, input handlers.
  useEffect(() => {
    const cv = canvas.current;
    const box = host.current;
    if (!cv || !box) return;
    const renderer = new GraphRenderer(cv, scene, readPalette(dark));
    const layout = new LayoutClient();
    const L = live.current;
    L.settled = false;
    L.hover = -1;
    cb.current.onHover(-1);

    const state = () => ({
      pos: L.pos,
      visible: L.visible,
      view: L.view,
      hover: L.hover,
      matches: L.matches,
      marked: L.marked,
      focusGroup: L.focusGroup,
      colourByGroup: L.colourByFolder,
    });

    let frame = 0;
    const redraw = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        renderer.draw(state());
        const st = renderer.stats;
        setStats((p) =>
          p.nodes === st.nodes &&
          p.edges === st.edges &&
          Math.abs(p.ms - st.ms) < 1 &&
          p.settled === L.settled
            ? p
            : { nodes: st.nodes, edges: st.edges, ms: st.ms, settled: L.settled },
        );
      });
    };
    redrawRef.current = redraw;

    // `?perf=1` publishes counters for the benchmark script. Reads only; nothing here writes back.
    if (new URLSearchParams(window.location.search).has('perf')) {
      (window as unknown as { __graphPerf: unknown }).__graphPerf = {
        frames: () => renderer.stats,
        settled: () => L.settled,
        ticks: () => L.stamp,
        // Includes the raster: canvas 2D records commands and paints later, so a 1px read-back
        // is what makes the cost of actually drawing the frame show up in the timing.
        drawNow: () => {
          const t = performance.now();
          renderer.draw(state());
          cv.getContext('2d')?.getImageData(0, 0, 1, 1);
          return performance.now() - t;
        },
        recordMs: () => renderer.stats.ms,
        zoom: (k: number) => {
          L.autoFit = false;
          L.view.k = k;
        },
        pickAt: (x: number, y: number) => renderer.pick(x, y, state(), L.stamp),
        nodes: () => scene.n,
        titleOf: (i: number) => scene.titles[i],
        indexOf: (id: string) => scene.indexOf.get(id) ?? -1,
        screenOf: (i: number) => {
          const r = cv.getBoundingClientRect();
          return {
            x: r.x + renderer.w / 2 + L.view.x + (L.pos[2 * i] as number) * L.view.k,
            y: r.y + renderer.h / 2 + L.view.y + (L.pos[2 * i + 1] as number) * L.view.k,
          };
        },
      };
    }

    const fitView = (ease: number) => {
      const { pos, visible: v } = L;
      let x0 = Number.POSITIVE_INFINITY;
      let x1 = Number.NEGATIVE_INFINITY;
      let y0 = Number.POSITIVE_INFINITY;
      let y1 = Number.NEGATIVE_INFINITY;
      let any = false;
      for (let i = 0; i < scene.n; i++) {
        if (!v[i]) continue;
        any = true;
        const x = pos[2 * i] as number;
        const y = pos[2 * i + 1] as number;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      if (!any || renderer.w === 0) return;
      const pad = 60;
      const k = Math.min(
        1.6,
        Math.max(
          0.02,
          Math.min(
            (renderer.w - pad * 2) / Math.max(x1 - x0, 1),
            (renderer.h - pad * 2) / Math.max(y1 - y0, 1),
          ),
        ),
      );
      L.view.k += (k - L.view.k) * ease;
      L.view.x += (-((x0 + x1) / 2) * L.view.k - L.view.x) * ease;
      L.view.y += (-((y0 + y1) / 2) * L.view.k - L.view.y) * ease;
    };

    // ---- layout in the worker ----------------------------------------------------------
    // Where to start: from the previous scene when only open documents changed, from the
    // saved positions on a first visit, from scratch when there is neither.
    const prev = L.scene;
    let start: { pos?: Float32Array; alpha: number };
    if (prev === scene && L.pos.length === scene.n * 2)
      start = { pos: L.pos as Float32Array, alpha: 0.02 };
    else if (prev && L.pos.length === prev.n * 2)
      start = carryPositions(prev, L.pos as Float32Array, scene);
    else start = seed(scene, loadPositions());
    L.pos = start.pos ? Float32Array.from(start.pos) : new Float32Array(scene.n * 2);
    L.scene = scene;

    let saveTimer = 0;
    layout.listen((t) => {
      L.pos = t.pos;
      L.stamp++;
      L.settled = t.settled;
      if (L.autoFit) fitView(0.2);
      redraw();
      if (t.settled) {
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => savePositions(scene, L.pos as Float32Array), 400);
      }
    });
    layout.init(scene.n, scene.edges, start.pos, start.alpha, edgeScale(scene.edgeKind));

    // ---- sizing -------------------------------------------------------------------------
    const ro = new ResizeObserver(() => {
      renderer.resize(box.clientWidth, box.clientHeight);
      if (L.autoFit) fitView(1);
      redraw();
    });
    ro.observe(box);
    renderer.resize(box.clientWidth, box.clientHeight);

    // ---- pointer ------------------------------------------------------------------------
    const local = (e: PointerEvent | WheelEvent) => {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    let dragging = -1;
    let panning = false;
    let moved = false;
    let last = { x: 0, y: 0 };
    const onDown = (e: PointerEvent) => {
      const p = local(e);
      last = p;
      moved = false;
      dragging = renderer.pick(p.x, p.y, state(), L.stamp);
      panning = dragging < 0;
      L.autoFit = false;
      cv.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      const p = local(e);
      if (dragging >= 0) {
        if (Math.hypot(p.x - last.x, p.y - last.y) > 3) moved = true;
        if (moved) {
          const w = renderer.toWorld(p.x, p.y, L.view);
          // Move locally for instant feedback; the worker then carries the neighbours along.
          L.pos[2 * dragging] = w.x;
          L.pos[2 * dragging + 1] = w.y;
          layout.pin(dragging, w.x, w.y);
          L.stamp++;
          redraw();
        }
      } else if (panning && e.buttons) {
        L.view.x += p.x - last.x;
        L.view.y += p.y - last.y;
        last = p;
        redraw();
      } else {
        const i = renderer.pick(p.x, p.y, state(), L.stamp);
        if (i !== L.hover) {
          L.hover = i;
          cv.style.cursor = i >= 0 ? 'pointer' : 'grab';
          cb.current.onHover(i);
          redraw();
        }
      }
    };
    const onUp = (e: PointerEvent) => {
      if (dragging >= 0) {
        layout.unpin(dragging);
        if (!moved) cb.current.onClick(dragging, e.shiftKey);
        else layout.reheat(0.2);
      }
      dragging = -1;
      panning = false;
      cv.releasePointerCapture(e.pointerId);
    };
    const onLeave = () => {
      if (L.hover !== -1 && dragging < 0) {
        L.hover = -1;
        cb.current.onHover(-1);
        redraw();
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      L.autoFit = false;
      const p = local(e);
      const before = renderer.toWorld(p.x, p.y, L.view);
      L.view.k = Math.min(6, Math.max(0.01, L.view.k * Math.exp(-e.deltaY * 0.0015)));
      L.view.x = p.x - renderer.w / 2 - before.x * L.view.k;
      L.view.y = p.y - renderer.h / 2 - before.y * L.view.k;
      redraw();
    };
    cv.style.cursor = 'grab';
    cv.addEventListener('pointerdown', onDown);
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
    cv.addEventListener('pointerleave', onLeave);
    cv.addEventListener('wheel', onWheel, { passive: false });

    // Smoothly bring one node to the middle of the view at a readable zoom.
    let flying = 0;
    flyRef.current = (i: number) => {
      L.autoFit = false;
      cancelAnimationFrame(flying);
      const tx = L.pos[2 * i] as number;
      const ty = L.pos[2 * i + 1] as number;
      const k = Math.max(L.view.k, 1.2);
      const step = () => {
        L.view.k += (k - L.view.k) * 0.18;
        L.view.x += (-tx * L.view.k - L.view.x) * 0.18;
        L.view.y += (-ty * L.view.k - L.view.y) * 0.18;
        redraw();
        if (Math.abs(k - L.view.k) > 0.004 || Math.abs(-tx * L.view.k - L.view.x) > 0.5)
          flying = requestAnimationFrame(step);
      };
      flying = requestAnimationFrame(step);
    };

    return () => {
      cancelAnimationFrame(flying);
      cancelAnimationFrame(frame);
      window.clearTimeout(saveTimer);
      ro.disconnect();
      layout.dispose();
      cv.removeEventListener('pointerdown', onDown);
      cv.removeEventListener('pointermove', onMove);
      cv.removeEventListener('pointerup', onUp);
      cv.removeEventListener('pointerleave', onLeave);
      cv.removeEventListener('wheel', onWheel);
      redrawRef.current = () => {};
    };
  }, [scene, dark]);

  // Filters and search change what is drawn, not where it is: a redraw is all it takes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the refs above carry the values
  useEffect(() => {
    redrawRef.current();
  }, [input.visible, input.matches, input.marked, input.focusGroup, input.colourByFolder]);

  return { host, canvas, stats, fly };
}
