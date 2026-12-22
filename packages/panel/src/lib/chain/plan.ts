import type { MemoryItem } from '../../api/types';
import { isSessionRecord, sessionState, workspaceLabel } from '../lineage';
import type { ChainNode } from './graph';

export interface WorkspaceOption {
  /** `''` is the sessions recorded without a project. */
  key: string;
  label: string;
  sessions: number;
  /** Sessions with text no belief reflects yet. */
  pending: number;
}

/** The projects that have sessions, newest first, with the untagged bucket last. */
export function workspaceOptions(sessions: readonly MemoryItem[]): WorkspaceOption[] {
  const by = new Map<string, { sessions: number; pending: number; at: number }>();
  for (const s of sessions) {
    if (!isSessionRecord(s)) continue;
    const key = s.workspace ?? '';
    const cur = by.get(key) ?? { sessions: 0, pending: 0, at: 0 };
    cur.sessions += 1;
    if (sessionState(s) === 'new') cur.pending += 1;
    cur.at = Math.max(cur.at, s.updatedAt ?? 0);
    by.set(key, cur);
  }
  const rows = [...by.entries()].map(([key, v]) => ({
    key,
    label: workspaceLabel(key) || 'No project',
    sessions: v.sessions,
    pending: v.pending,
    at: v.at,
  }));
  const named = rows.filter((r) => r.key).sort((a, b) => b.at - a.at);
  const none = rows.filter((r) => !r.key);
  return [...named, ...none].map(({ at: _at, ...r }) => r);
}

/** `repo` for a project key, the document's name for a document, or a plain word when not chosen. */
export const refLabel = (n: ChainNode): string => {
  if (n.kind === 'document') return n.name ?? (n.ref === undefined ? 'Not chosen' : n.ref);
  if (n.ref === undefined) return 'Not chosen';
  return workspaceLabel(n.ref) || 'No project';
};

export interface DocumentOption {
  /** What a recall `sources` entry names: `kdoc_<hash>`, `pgdoc_<hash>`, or the memory id. */
  docId: string;
  name: string;
  /** How many sections it was cut into; 1 for a single memory. */
  sections: number;
  folder: string;
}

/** Imported documents the viewer can recall, one per document, newest first. */
export function documentOptions(rows: readonly MemoryItem[]): DocumentOption[] {
  const seen = new Set<string>();
  const out: Array<DocumentOption & { at: number }> = [];
  for (const r of rows) {
    if (r.track !== 'knowledge' || r.superseded || r.draft || !r.docId || seen.has(r.docId))
      continue;
    seen.add(r.docId);
    out.push({
      docId: r.docId,
      name: r.title || r.docId,
      sections: r.sections ?? 1,
      folder: r.folder,
      at: r.updatedAt ?? 0,
    });
  }
  return out.sort((a, b) => b.at - a.at).map(({ at: _at, ...d }) => d);
}
