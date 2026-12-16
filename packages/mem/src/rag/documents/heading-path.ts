/**
 * Markdown heading-path extraction — a pure kernel helper for the tiered /
 * markdown splitters. No IO, no LLM.
 *
 * Given a document, {@link buildHeadingIndex} scans every ATX heading
 * (`#`..`######`) once and records, for each heading, its byte offset and the
 * full breadcrumb of ancestor headings leading to it (a "heading path").
 * {@link headingPathAt} then answers "which heading path is in effect at
 * offset X" for any chunk start — used to tag chunks with `headingPath` and to
 * prepend context to the embedding input.
 */

export interface HeadingEntry {
  /** Offset (char index) of the heading line start in the source text. */
  offset: number;
  /** ATX level, 1–6. */
  level: number;
  /** Breadcrumb of heading titles from the top down to and including this one. */
  path: string[];
  /** Same breadcrumb with each element's ATX level — for structured metadata. */
  headers: HeadingCrumb[];
}

/** One rung of a heading breadcrumb: its ATX level and title text. */
export interface HeadingCrumb {
  level: number;
  text: string;
}

/** Line-start ATX heading: 1–6 '#', a space, then the title (trailing `#` ok). */
const HEADING_LINE_RE = /^(#{1,6}) +(.+?)#*\s*$/;
/** Opening/closing fence: 3+ backticks or tildes at line start (info string ok). */
const FENCE_RE = /^(```+|~~~+)/;

/**
 * Walk lines tracking fenced code blocks, invoking `onHeading` only for ATX
 * headings that sit *outside* a code fence. `offset` is the char index of the
 * line start. Shared by {@link buildHeadingIndex} and the tiered splitter so
 * both agree on what counts as a heading (a `# ` line inside a ``` fence is
 * code, not a heading).
 */
export function forEachHeadingLine(
  text: string,
  onHeading: (offset: number, level: number, title: string) => void,
): void {
  let offset = 0;
  let inFence = false;
  let fenceMarker = '';
  for (const line of text.split('\n')) {
    const fence = FENCE_RE.exec(line.trimStart());
    if (fence) {
      const marker = fence[1][0]; // '`' or '~'
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
    } else if (!inFence) {
      const h = HEADING_LINE_RE.exec(line);
      if (h) onHeading(offset, h[1].length, h[2].trim());
    }
    offset += line.length + 1; // +1 for the '\n' consumed by split
  }
}

/**
 * Scan every ATX heading and build its ancestor breadcrumb. Deeper headings
 * replace same-or-deeper levels on a running stack, so `## B` under `# A`
 * yields path `['A', 'B']`. Headings inside fenced code blocks are ignored.
 */
export function buildHeadingIndex(text: string): HeadingEntry[] {
  const entries: HeadingEntry[] = [];
  const stack: { level: number; title: string }[] = [];
  forEachHeadingLine(text, (offset, level, title) => {
    // Pop any heading at the same or deeper level — they are not ancestors.
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, title });
    entries.push({
      offset,
      level,
      path: stack.map((s) => s.title),
      headers: stack.map((s) => ({ level: s.level, text: s.title })),
    });
  });
  return entries;
}

/**
 * The heading path in effect at `offset`: the breadcrumb of the closest
 * heading at or before that offset. Returns `[]` for content before the first
 * heading (or a document with no headings). `index` must be sorted by offset,
 * which {@link buildHeadingIndex} guarantees.
 */
export function headingPathAt(index: HeadingEntry[], offset: number): string[] {
  const found = findHeadingAt(index, offset);
  return found >= 0 ? index[found].path : [];
}

/**
 * The structured heading breadcrumb (level + text per rung) in effect at
 * `offset`. Parallels {@link headingPathAt} but preserves ATX levels for
 * structured chunk metadata. Returns `[]` before the first heading.
 */
export function headersAt(index: HeadingEntry[], offset: number): HeadingCrumb[] {
  const found = findHeadingAt(index, offset);
  return found >= 0 ? index[found].headers : [];
}

/** Binary-search the closest heading at or before `offset`; -1 if none. */
function findHeadingAt(index: HeadingEntry[], offset: number): number {
  let lo = 0;
  let hi = index.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (index[mid].offset <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}
