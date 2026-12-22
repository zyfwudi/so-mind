import { ChevronDown, ChevronRight, FolderGit2, Info } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { MemoryItem } from '../api/types';
import { evidenceSummary, memoryHeading, parseEvidence } from '../lib/evidence';
import { timeAgo } from '../lib/format';
import {
  type SessionGroup,
  groupBeliefsBySession,
  groupSessionsByWorkspace,
  sessionState,
  workspaceLabel,
} from '../lib/lineage';
import { Tip } from './ui/tip';

/** Folded projects, kept so the list opens the way it was left. Unfolded is the default. */
const FOLDED_KEY = 'so-mind.workspace-folded.v1';

function readFolded(): Set<string> {
  try {
    const raw = JSON.parse((localStorage.getItem(FOLDED_KEY) ?? localStorage.getItem('so-memory.workspace-folded.v1')) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/**
 * Beliefs grouped by the session they were distilled from. A group is headed by the
 * session's opening ask and folds open to its beliefs; each belief still opens its own
 * page, which follows it back to the evidence.
 */
export function SessionGroups(props: {
  items: MemoryItem[];
  activeId?: string;
  /** The project whose page is open, if any. */
  activeProject?: string;
  onOpen: (id: string) => void;
  /** Open a project's page (its description and instruction files). */
  onOpenProject?: (key: string) => void;
}) {
  const { groups, ungrouped } = useMemo(() => groupBeliefsBySession(props.items), [props.items]);
  const workspaces = useMemo(() => groupSessionsByWorkspace(groups), [groups]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [folded, setFolded] = useState<Set<string>>(readFolded);

  const fold = (key: string) =>
    setFolded((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      localStorage.setItem(FOLDED_KEY, JSON.stringify([...next]));
      return next;
    });

  // Reveal the open belief: its session unfolds, and so does the project it sits in.
  useEffect(() => {
    if (!props.activeId) return;
    const g = groups.find(
      (x) => x.evidence.id === props.activeId || x.beliefs.some((b) => b.id === props.activeId),
    );
    if (!g) return;
    setOpen((s) => new Set([...s, g.evidence.id]));
    const key = g.evidence.workspace ?? '';
    setFolded((cur) => {
      if (!cur.has(key)) return cur;
      const next = new Set(cur);
      next.delete(key);
      return next;
    });
  }, [props.activeId, groups]);

  const toggle = (id: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const belief = (b: MemoryItem, depth: number) => (
    <li key={b.id}>
      <div
        className={b.id === props.activeId ? 'lin-row on' : 'lin-row'}
        style={{ paddingLeft: `calc(var(--row-pad) + ${depth} * var(--tree-step))` }}
      >
        <span className="lin-chev" aria-hidden />
        <button
          type="button"
          className="lin-main"
          aria-current={b.id === props.activeId ? 'true' : undefined}
          onClick={() => props.onOpen(b.id)}
        >
          <span className="lin-title">{memoryHeading(b.content, b.title)}</span>
          {b.derived?.importance !== undefined ? (
            <Tip tip={'Score set when it was distilled'}>
              <span className="lin-n">{b.derived.importance}</span>
            </Tip>
          ) : null}
        </button>
      </div>
    </li>
  );

  const session = (g: SessionGroup, depth: number) => {
    const expanded = open.has(g.evidence.id);
    // The distiller's title when there is one; the opening ask is the fallback for older sessions.
    const heading = g.evidence.sessionTitle || evidenceSummary(parseEvidence(g.evidence.content));
    // A session that was continued after its last distill has text no belief reflects yet.
    const state = sessionState(g.evidence);
    const hadBefore = !!g.evidence.distill?.at;
    return (
      <li key={g.evidence.id}>
        <div
          className={g.evidence.id === props.activeId ? 'lin-row on' : 'lin-row'}
          style={{ paddingLeft: `calc(var(--row-pad) + ${depth} * var(--tree-step))` }}
        >
          <button
            type="button"
            className="lin-chev"
            aria-label={expanded ? 'Collapse session' : 'Expand session'}
            onClick={() => toggle(g.evidence.id)}
          >
            {expanded ? (
              <ChevronDown size={13} strokeWidth={1.75} />
            ) : (
              <ChevronRight size={13} strokeWidth={1.75} />
            )}
          </button>
          <button
            type="button"
            className="lin-main"
            aria-current={g.evidence.id === props.activeId ? 'true' : undefined}
            onClick={() => {
              // The session's own page holds its summary; opening it also unfolds the group.
              setOpen((cur) => new Set([...cur, g.evidence.id]));
              props.onOpen(g.evidence.id);
            }}
          >
            <span className="lin-tag lin-L1">Session</span>
            <span className="lin-title">{heading}</span>
            {state === 'new' ? (
              <Tip
                tip={
                  hadBefore
                    ? 'Continued since it was last distilled. The new part is read next time.'
                    : 'Not distilled yet.'
                }
              >
                <span className="lin-new">{hadBefore ? 'Continued' : 'New'}</span>
              </Tip>
            ) : null}
            <span className="lin-n">{g.beliefs.length}</span>
            <span className="lin-time">{timeAgo(g.beliefs[0]?.updatedAt)}</span>
          </button>
        </div>
        {expanded ? <ul>{g.beliefs.map((b) => belief(b, depth + 1))}</ul> : null}
      </li>
    );
  };

  return (
    <ul className="lineage">
      {workspaces.map((w) => {
        const isFolded = folded.has(w.key);
        const name = w.key ? workspaceLabel(w.key) : 'No project';
        return (
          <li key={w.key || '(none)'}>
            <div className="lin-row lin-ws-row">
              <button
                type="button"
                className="lin-chev"
                aria-label={isFolded ? `Expand ${name}` : `Collapse ${name}`}
                aria-expanded={!isFolded}
                onClick={() => fold(w.key)}
              >
                {isFolded ? (
                  <ChevronRight size={13} strokeWidth={1.75} />
                ) : (
                  <ChevronDown size={13} strokeWidth={1.75} />
                )}
              </button>
              <Tip tip={w.key || 'Sessions recorded before projects were tracked'}>
                <button type="button" className="lin-main" onClick={() => fold(w.key)}>
                  <FolderGit2 size={14} strokeWidth={1.75} className="lin-ws-icon" aria-hidden />
                  <span className={w.key ? 'lin-ws-name' : 'lin-ws-name dim'}>{name}</span>
                  {isFolded && w.pending > 0 ? (
                    <Tip tip={'Sessions here with text not yet distilled'}>
                      <span className="lin-new">{w.pending} pending</span>
                    </Tip>
                  ) : null}
                  <Tip tip={'Sessions'}>
                    <span className="lin-n">{w.groups.length}</span>
                  </Tip>
                </button>
              </Tip>
              {w.key && props.onOpenProject ? (
                <Tip tip={'What this project is'}>
                  <button
                    type="button"
                    className={props.activeProject === w.key ? 'lin-info on' : 'lin-info'}
                    aria-label={`About ${name}`}
                    onClick={() => props.onOpenProject?.(w.key)}
                  >
                    <Info size={14} strokeWidth={1.75} />
                  </button>
                </Tip>
              ) : null}
            </div>
            {isFolded ? null : <ul>{w.groups.map((g) => session(g, 1))}</ul>}
          </li>
        );
      })}
      {ungrouped.length > 0 ? (
        <li>
          <div className="lin-row">
            <span className="lin-chev" aria-hidden />
            <span className="lin-main">
              <span className="lin-tag lin-L0">Other</span>
              <span className="lin-title dim">Beliefs whose session is not loaded</span>
              <span className="lin-n">{ungrouped.length}</span>
            </span>
          </div>
          <ul>{ungrouped.map((b) => belief(b, 1))}</ul>
        </li>
      ) : null}
    </ul>
  );
}
