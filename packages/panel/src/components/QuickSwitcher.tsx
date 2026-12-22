import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { MemoryItem } from '../api/types';
import type { PageMode } from './NoteTree';
import { TextInput } from './ui/fields';

/** Cmd/Ctrl+K: type to search every memory by text, Enter or click to open. */
export function QuickSwitcher(props: {
  /** Only offer what the current page lists. */
  scope?: PageMode;
  onClose: () => void;
  onPick: (id: string) => void;
}) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<MemoryItem[]>([]);
  const [cursor, setCursor] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => input.current?.focus(), []);

  // Debounced server-side substring search; an empty box lists the newest notes.
  useEffect(() => {
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const page = await api.listMemories({
          ...(q.trim() ? { q: q.trim() } : {}),
          tracks: ['knowledge'],
          collapse: 'sections',
          limit: 12,
        });
        if (stale) return;
        setHits(
          page.items.filter(
            (m) =>
              !m.superseded &&
              (props.scope === 'notes'
                ? m.kind === 'note'
                : props.scope === 'knowledge'
                  ? !m.draft
                  : true),
          ),
        );
        setCursor(0);
      } catch {
        if (!stale) setHits([]);
      }
    }, 120);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [q, props.scope]);

  return (
    <div className="overlay">
      <button
        type="button"
        className="overlay-dismiss"
        aria-label="Close quick switcher"
        tabIndex={-1}
        onClick={props.onClose}
      />
      <div className="switcher" role="dialog" aria-label="Quick switcher">
        <TextInput
          autoFocus
          value={q}
          placeholder="Search notes…"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') props.onClose();
            else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setCursor((c) => Math.min(c + 1, hits.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setCursor((c) => Math.max(c - 1, 0));
            } else if (e.key === 'Enter' && hits[cursor]) props.onPick(hits[cursor].id);
          }}
        />
        <ul>
          {hits.map((m, i) => (
            <li key={m.id}>
              <button
                type="button"
                className={i === cursor ? 'hit on' : 'hit'}
                onMouseEnter={() => setCursor(i)}
                onClick={() => props.onPick(m.id)}
              >
                <span className={`pip ${m.track}`} />
                <strong>{m.title}</strong>
                <span className="dim">{m.folder || m.layer}</span>
              </button>
            </li>
          ))}
          {hits.length === 0 ? <li className="dim pad">No matches.</li> : null}
        </ul>
      </div>
    </div>
  );
}
