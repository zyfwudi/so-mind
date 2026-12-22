export interface LabelCandidate {
  i: number;
  /** Screen position of the node centre. */
  x: number;
  y: number;
  /** Screen radius, so the label sits clear of the dot. */
  r: number;
  /** Higher wins a collision. */
  priority: number;
  /** Measured width in px. */
  w: number;
}

/** A dot the labels must not cover, in screen space. */
export interface Obstacle {
  x: number;
  y: number;
  r: number;
}

export interface PlacedLabel {
  i: number;
  /** Screen position of the label's horizontal centre and top edge. */
  x: number;
  y: number;
}

const BIN = 64;
const KEY = 100003;

type Box = [left: number, right: number, top: number, bottom: number];

/**
 * Pick labels that overlap neither each other nor any node, best first, at most `max`.
 * Each label tries below its dot, then above it; if neither fits it is dropped, since a
 * label sitting on top of another node reads as that node's name. A coarse grid of boxes
 * keeps this linear in the number of candidates and obstacles, so thousands of them cost
 * little while only the few labels that fit are ever drawn.
 */
export function placeLabels(
  candidates: LabelCandidate[],
  max: number,
  obstacles: readonly Obstacle[] = [],
  height = 14,
  gap = 3,
): PlacedLabel[] {
  const grid = new Map<number, Box[]>();
  const eachCell = (b: Box, visit: (key: number) => boolean | void): boolean => {
    for (let bx = Math.floor(b[0] / BIN); bx <= Math.floor(b[1] / BIN); bx++) {
      for (let by = Math.floor(b[2] / BIN); by <= Math.floor(b[3] / BIN); by++) {
        if (visit(bx * KEY + by)) return true;
      }
    }
    return false;
  };
  const add = (b: Box) =>
    void eachCell(b, (key) => {
      const list = grid.get(key);
      if (list) list.push(b);
      else grid.set(key, [b]);
    });
  const clashes = (b: Box) =>
    eachCell(b, (key) => {
      for (const t of grid.get(key) ?? []) {
        if (b[0] < t[1] && b[1] > t[0] && b[2] < t[3] && b[3] > t[2]) return true;
      }
      return false;
    });

  for (const o of obstacles) add([o.x - o.r, o.x + o.r, o.y - o.r, o.y + o.r]);

  const sorted = [...candidates].sort((a, b) => b.priority - a.priority || a.i - b.i);
  const out: PlacedLabel[] = [];
  for (const c of sorted) {
    if (out.length >= max) break;
    const left = c.x - c.w / 2 - gap;
    const right = c.x + c.w / 2 + gap;
    let placed: Box | undefined;
    for (const top of [c.y + c.r + 2, c.y - c.r - 2 - height]) {
      // A label keeps a 2px gap from its own dot, so only other nodes and labels can clash.
      const box: Box = [left, right, top, top + height];
      if (!clashes(box)) {
        placed = box;
        break;
      }
    }
    if (!placed) continue;
    add(placed);
    out.push({ i: c.i, x: c.x, y: placed[2] });
  }
  return out;
}
