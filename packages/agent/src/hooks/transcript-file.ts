import { open, stat } from 'node:fs/promises';
import { type LatestTurn, latestTurn } from './transcript.js';

/** Tail windows tried in turn: most turns fit the first, a long tool-heavy one needs more. */
const WINDOWS = [512 * 1024, 4 * 1024 * 1024, 32 * 1024 * 1024] as const;

/** Read the last `bytes` of a file as text, dropping the partial first line. */
async function readTail(path: string, bytes: number): Promise<{ text: string; whole: boolean }> {
  const { size } = await stat(path);
  const start = Math.max(0, size - bytes);
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    if (start === 0) return { text, whole: true };
    // The window starts mid-line: the first line is a fragment and would not parse anyway.
    const nl = text.indexOf('\n');
    return { text: nl < 0 ? '' : text.slice(nl + 1), whole: false };
  } finally {
    await fh.close();
  }
}

/**
 * The latest turn of a Claude Code transcript file, reading only as much of its tail
 * as it takes to reach the prompt that started the turn (a session file can be tens of
 * MB). Only `.jsonl` paths are read: the path arrives in a hook payload, and what is
 * read here ends up stored as memory, so it must not be steerable at an arbitrary file.
 */
export async function readLatestTurn(path: string): Promise<LatestTurn | undefined> {
  if (!path.endsWith('.jsonl')) return undefined;
  for (const bytes of WINDOWS) {
    const { text, whole } = await readTail(path, bytes);
    const turn = latestTurn(text);
    if (turn || whole) return turn;
  }
  return undefined;
}
