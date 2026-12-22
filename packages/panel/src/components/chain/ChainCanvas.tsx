import {
  type DragEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { edgePath, inPort, outPort, worldSize } from '../../lib/chain/geometry';
import {
  type ChainGraph,
  type ChainNode,
  KIND_META,
  NODE_H,
  NODE_W,
  type Connect,
  canConnect,
} from '../../lib/chain/graph';
import type { NodeRun } from '../../lib/chain/read';
import { ChainNodeView, type LinkHint } from './ChainNode';
import { KIND_VAR, PALETTE_MIME, type PaletteDrop } from './kinds';

interface Props {
  graph: ChainGraph;
  selectedNode?: string;
  selectedEdge?: string;
  runs: ReadonlyMap<string, NodeRun>;
  issues: ReadonlyMap<string, string>;
  describe: (n: ChainNode) => { title: string; sub: string };
  readOnly: boolean;
  /** Show each node's own second line even when it has a run state (a workflow chart). */
  keepSub?: boolean;
  /** Nodes keep their place (a chart laid out by the page), but links can still be made. */
  fixedNodes?: boolean;
  /** Replaces the rule for which link may be made (default: the chain rules). */
  rule?: (g: ChainGraph, from: string, to: string) => Connect;
  empty: ReactNode;
  onSelectNode: (id: string | undefined) => void;
  onSelectEdge: (id: string | undefined) => void;
  onMoveNode: (id: string, x: number, y: number) => void;
  onConnect: (from: string, to: string) => void;
  /** A link the rules refuse: the page shows the reason. */
  onReject: (reason: string) => void;
  onDropNew: (drop: PaletteDrop, x: number, y: number) => void;
}

const DRAG_SLOP = 4;

/**
 * The flow canvas. Nodes are absolutely placed in a scrollable "world"; links are SVG curves
 * underneath. A link is made by dragging from a node's right port onto another node, or by
 * clicking the port and then clicking the target (both end in {@link Props.onConnect}).
 */
export function ChainCanvas(props: Props) {
  const { graph } = props;
  const world = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const suppressClick = useRef(false);
  const [linkFrom, setLinkFrom] = useState<string>();
  const [cursor, setCursor] = useState<{ x: number; y: number }>();

  const toWorld = (e: { clientX: number; clientY: number }) => {
    const r = world.current?.getBoundingClientRect();
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setLinkFrom(undefined);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // A node removed mid-link must not leave a dangling link behind.
  useEffect(() => {
    if (linkFrom && !graph.nodes.some((n) => n.id === linkFrom)) setLinkFrom(undefined);
  }, [graph.nodes, linkFrom]);

  const tryConnect = (from: string, to: string) => {
    const r = (latest.current.rule ?? canConnect)(latest.current.graph, from, to);
    if (r.ok) latest.current.onConnect(from, to);
    else latest.current.onReject(r.reason);
  };

  const startNodeDrag = (e: PointerEvent, node: ChainNode) => {
    suppressClick.current = false;
    if (e.button !== 0 || props.readOnly || props.fixedNodes) return;
    const p = toWorld(e);
    const grab = { dx: p.x - node.x, dy: p.y - node.y, sx: e.clientX, sy: e.clientY, moved: false };
    const move = (ev: globalThis.PointerEvent) => {
      if (!grab.moved && Math.hypot(ev.clientX - grab.sx, ev.clientY - grab.sy) < DRAG_SLOP) return;
      grab.moved = true;
      const q = toWorld(ev);
      latest.current.onMoveNode(
        node.id,
        Math.max(0, Math.round(q.x - grab.dx)),
        Math.max(0, Math.round(q.y - grab.dy)),
      );
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      suppressClick.current = grab.moved;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const startLink = (e: PointerEvent, node: ChainNode) => {
    e.stopPropagation();
    if (e.button !== 0 || props.readOnly) return;
    setLinkFrom(node.id);
    setCursor(toWorld(e));
    const start = { x: e.clientX, y: e.clientY };
    const up = (ev: globalThis.PointerEvent) => {
      window.removeEventListener('pointerup', up);
      if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_SLOP) return; // a click: stay armed
      const to = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest<HTMLElement>('[data-node-id]');
      setLinkFrom(undefined);
      if (to?.dataset.nodeId && to.dataset.nodeId !== node.id)
        tryConnect(node.id, to.dataset.nodeId);
    };
    window.addEventListener('pointerup', up);
  };

  const activate = (node: ChainNode) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (linkFrom && linkFrom !== node.id) {
      tryConnect(linkFrom, node.id);
      setLinkFrom(undefined);
      return;
    }
    setLinkFrom(undefined);
    props.onSelectNode(node.id);
  };

  const hintFor = (n: ChainNode): LinkHint | undefined => {
    if (!linkFrom) return undefined;
    if (n.id === linkFrom) return 'origin';
    return (props.rule ?? canConnect)(graph, linkFrom, n.id).ok ? 'can' : 'cannot';
  };

  const onDrop = (e: DragEvent) => {
    const raw = e.dataTransfer.getData(PALETTE_MIME);
    if (!raw) return;
    e.preventDefault();
    try {
      const drop = JSON.parse(raw) as PaletteDrop;
      const p = toWorld(e);
      props.onDropNew(
        drop,
        Math.max(0, Math.round(p.x - NODE_W / 2)),
        Math.max(0, Math.round(p.y - NODE_H / 2)),
      );
    } catch {
      // Not ours: ignore.
    }
  };

  const size = worldSize(graph.nodes, props.fixedNodes === true);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const from = linkFrom ? byId.get(linkFrom) : undefined;

  return (
    <section className="chain-canvas" aria-label="Chain canvas">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a background click clears the selection; keyboard users have Escape and the inspector buttons */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: same as above */}
      <div
        ref={world}
        className={linkFrom ? 'chain-world linking' : 'chain-world'}
        style={{ width: size.w, height: size.h }}
        onPointerMove={(e) => linkFrom && setCursor(toWorld(e))}
        onDragOver={(e) => e.dataTransfer.types.includes(PALETTE_MIME) && e.preventDefault()}
        onDrop={onDrop}
        onClick={(e) => {
          if (e.target !== e.currentTarget) return;
          setLinkFrom(undefined);
          props.onSelectNode(undefined);
          props.onSelectEdge(undefined);
        }}
      >
        <svg className="chain-edges" width={size.w} height={size.h}>
          <title>Links between nodes</title>
          <defs>
            {graph.edges.map((e) => {
              const a = byId.get(e.from);
              const b = byId.get(e.to);
              if (!a || !b) return null;
              const p = outPort(a);
              const q = inPort(b);
              return (
                <linearGradient
                  key={e.id}
                  id={`g-${e.id}`}
                  gradientUnits="userSpaceOnUse"
                  x1={p.x}
                  y1={p.y}
                  x2={q.x === p.x ? p.x + 1 : q.x}
                  y2={q.y === p.y ? p.y + 0.01 : q.y}
                >
                  <stop offset="0" style={{ stopColor: KIND_VAR[a.kind] }} />
                  <stop offset="1" style={{ stopColor: KIND_VAR[b.kind] }} />
                </linearGradient>
              );
            })}
          </defs>
          {graph.edges.map((e) => {
            const a = byId.get(e.from);
            const b = byId.get(e.to);
            if (!a || !b) return null;
            const d = edgePath(outPort(a), inPort(b));
            const on = props.selectedEdge === e.id;
            const live = props.runs.get(e.to)?.state === 'running';
            return (
              <g key={e.id} className={on ? 'chain-edge sel' : 'chain-edge'}>
                {/* biome-ignore lint/a11y/useSemanticElements: an SVG path cannot be a <button> */}
                <path
                  className="chain-edge-hit"
                  d={d}
                  role="button"
                  tabIndex={0}
                  aria-label={`Link from ${KIND_META[a.kind].label} to ${KIND_META[b.kind].label}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    props.onSelectNode(undefined);
                    props.onSelectEdge(e.id);
                  }}
                  onKeyDown={(ev) => {
                    if (ev.key !== 'Enter' && ev.key !== ' ') return;
                    ev.preventDefault();
                    props.onSelectNode(undefined);
                    props.onSelectEdge(e.id);
                  }}
                />
                <path
                  className={live ? 'chain-edge-line flow' : 'chain-edge-line'}
                  d={d}
                  stroke={`url(#g-${e.id})`}
                />
              </g>
            );
          })}
          {from && cursor ? (
            <path
              className="chain-edge-line ghost"
              d={edgePath(outPort(from), cursor)}
              stroke={KIND_VAR[from.kind]}
            />
          ) : null}
        </svg>

        {graph.nodes.map((n) => {
          const d = props.describe(n);
          const issue = props.issues.get(n.id);
          const run = props.runs.get(n.id);
          const link = hintFor(n);
          return (
            <ChainNodeView
              key={n.id}
              node={n}
              title={d.title}
              sub={d.sub}
              selected={props.selectedNode === n.id}
              readOnly={props.readOnly}
              keepSub={props.keepSub === true}
              {...(issue ? { issue } : {})}
              {...(run ? { run } : {})}
              {...(link ? { link } : {})}
              onBodyPointerDown={(e) => startNodeDrag(e, n)}
              onActivate={() => activate(n)}
              onOutPointerDown={(e) => startLink(e, n)}
            />
          );
        })}

        {graph.nodes.length === 0 ? <div className="chain-empty">{props.empty}</div> : null}
      </div>
      {linkFrom ? (
        <div className="chain-linkbar" role="status">
          Pick a highlighted node to link to. <kbd>Esc</kbd> cancels.
        </div>
      ) : null}
    </section>
  );
}
