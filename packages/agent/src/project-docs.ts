import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { approxTokenLength, sha256Fingerprint } from '@so-memory/mem';

/** The files read from a project root, in display order. Subdirectories are not searched. */
export const PROJECT_DOC_NAMES = ['CLAUDE.md', 'AGENTS.md'] as const;
export type ProjectDocName = (typeof PROJECT_DOC_NAMES)[number];

/** A file longer than this (estimated tokens) is cut, so one huge file cannot flood the store. */
export const PROJECT_DOC_MAX_TOKENS = 2000;

/** Source files larger than this are not read at all; a real instructions file is far smaller. */
const MAX_FILE_BYTES = 512 * 1024;

export interface ProjectDoc {
  name: ProjectDocName;
  /** The text to store: the file, cut to {@link PROJECT_DOC_MAX_TOKENS} when longer. */
  content: string;
  /** Fingerprint of the whole file, so a change past the cut is still noticed. */
  hash: string;
  truncated: boolean;
}

/** `text` cut to at most `maxTokens` estimated tokens, on a line boundary when one is near. */
export function truncateToTokens(text: string, maxTokens: number): { text: string; cut: boolean } {
  if (approxTokenLength(text) <= maxTokens) return { text, cut: false };
  // Binary search the longest prefix that fits; the estimate is monotonic in length.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (approxTokenLength(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const head = text.slice(0, lo);
  const nl = head.lastIndexOf('\n');
  // Back up to a line break only when it costs little, so a long single line is not cut to nothing.
  const clean = nl > head.length * 0.8 ? head.slice(0, nl) : head;
  return { text: clean.trimEnd(), cut: true };
}

/**
 * The instruction files at a project root, or none. Missing, unreadable, empty and oversized
 * files are skipped without error: a project without them is the normal case.
 */
export async function readProjectDocs(root: string): Promise<ProjectDoc[]> {
  const out: ProjectDoc[] = [];
  for (const name of PROJECT_DOC_NAMES) {
    let raw: string;
    try {
      const buf = await readFile(join(root, name));
      if (buf.byteLength > MAX_FILE_BYTES) continue;
      raw = buf.toString('utf8');
    } catch {
      continue;
    }
    if (!raw.trim()) continue;
    const { text, cut } = truncateToTokens(raw.trim(), PROJECT_DOC_MAX_TOKENS);
    out.push({ name, content: text, hash: sha256Fingerprint(raw, ''), truncated: cut });
  }
  return out;
}
