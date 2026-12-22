import { Plus, RefreshCw } from 'lucide-react';
import { useMemo } from 'react';
import type { MemoryItem } from '../api/types';
import { memoryHeading } from '../lib/evidence';
import { timeAgo } from '../lib/format';
import { L2_HINT, L2_LABEL, type L2Kind, groupL2 } from '../lib/lineage';
import { Button } from './ui/primitives';
import { Tip } from './ui/tip';

const SECTION_TITLE: Record<L2Kind, string> = {
  persona: 'About you',
  profile: 'Written by you',
  lesson: 'Lessons',
};

/**
 * The L2 layer as three labelled sections. Each says what it holds and what to do next, so an
 * empty section is a prompt and not a blank: rebuild the distilled profile, write your own, or
 * wait for lessons to be drawn from sessions.
 */
export function ProfileSections(props: {
  items: MemoryItem[];
  activeId?: string;
  busy: boolean;
  readOnly: boolean;
  onOpen: (id: string) => void;
  onWrite: () => void;
  onRebuild: () => void;
}) {
  const sections = useMemo(() => groupL2(props.items), [props.items]);

  return (
    <div className="l2-sections">
      {sections.map(({ kind, items }) => (
        <section key={kind} className="l2-section" aria-label={SECTION_TITLE[kind]}>
          <header className="l2-head">
            <h3>{SECTION_TITLE[kind]}</h3>
            <span className="lin-n">{items.length}</span>
            {kind === 'persona' ? (
              <Button
                size="sm"
                variant="ghost"
                icon={RefreshCw}
                disabled={props.readOnly || props.busy}
                onClick={props.onRebuild}
              >
                {props.busy ? 'Rebuilding' : 'Rebuild'}
              </Button>
            ) : null}
            {kind === 'profile' ? (
              <Button
                size="sm"
                variant="ghost"
                icon={Plus}
                disabled={props.readOnly}
                onClick={props.onWrite}
              >
                Write
              </Button>
            ) : null}
          </header>
          {items.length === 0 ? (
            <p className="l2-empty dim-faint">{L2_HINT[kind]}</p>
          ) : (
            <ul className="lineage">
              {items.map((m) => (
                <li key={m.id}>
                  <div className={m.id === props.activeId ? 'lin-row on' : 'lin-row'}>
                    <button
                      type="button"
                      className="lin-main l2-main"
                      aria-current={m.id === props.activeId ? 'true' : undefined}
                      onClick={() => props.onOpen(m.id)}
                    >
                      <span className="lin-tag lin-L2">{L2_LABEL[kind]}</span>
                      <span className="lin-title">{memoryHeading(m.content, m.title)}</span>
                      {m.derived?.stale ? (
                        <Tip tip={'Out of date; it could not be rebuilt'}>
                          <span className="lin-n">stale</span>
                        </Tip>
                      ) : null}
                      <span className="lin-time">{timeAgo(m.updatedAt)}</span>
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
