import { type ChainNode, NODE_H, NODE_W } from './graph';

export interface Point {
  x: number;
  y: number;
}

/** Where a link leaves a node: the middle of its right edge. */
export const outPort = (n: Pick<ChainNode, 'x' | 'y'>): Point => ({
  x: n.x + NODE_W,
  y: n.y + NODE_H / 2,
});

/** Where a link enters a node: the middle of its left edge. */
export const inPort = (n: Pick<ChainNode, 'x' | 'y'>): Point => ({ x: n.x, y: n.y + NODE_H / 2 });

/** A smooth left-to-right curve. The handles lengthen with the gap, and never collapse when the target is behind. */
export function edgePath(a: Point, b: Point): string {
  const dx = Math.max(48, Math.abs(b.x - a.x) / 2);
  return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
}

/** Size of the scrollable canvas: room past the last node so there is always somewhere to drop. */
export function worldSize(
  nodes: ReadonlyArray<Pick<ChainNode, 'x' | 'y'>>,
  tight = false,
): { w: number; h: number } {
  // A chart laid out by the page has nothing to drop onto, so it needs only a small margin.
  const [padW, padH] = tight ? [16, 16] : [240, 200];
  return {
    w: Math.max(0, ...nodes.map((n) => n.x + NODE_W)) + padW,
    h: Math.max(0, ...nodes.map((n) => n.y + NODE_H)) + padH,
  };
}

/** A free spot for a node added without a drop position: the next column right of the rightmost node, or the start. */
export function nextSlot(nodes: ReadonlyArray<Pick<ChainNode, 'x' | 'y'>>): Point {
  if (nodes.length === 0) return { x: 32, y: 96 };
  const right = nodes.reduce((a, b) => (b.x > a.x ? b : a));
  const taken = nodes.filter((n) => Math.abs(n.x - right.x) < NODE_W / 2).length;
  return {
    x: right.x + (taken >= 3 ? NODE_W + 56 : 0),
    y: taken >= 3 ? 96 : right.y + NODE_H + 28,
  };
}
