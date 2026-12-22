import { ArrowUpRight, Loader2, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { MemoryItem } from '../api/types';
import { memoryHeading } from '../lib/evidence';
import { count, timeAgo } from '../lib/format';
import { distillProgress, sessionState } from '../lib/lineage';
import { MemoryView } from './MemoryView';
import { Button, Segmented } from './ui/primitives';
import { Tip } from './ui/tip';

type Tab = 'summary' | 'beliefs' | 'conversation';

/**
 * One session record in three tabs, so the recap, the beliefs drawn from it and the raw turns
 * stop sharing one long page. Summary also shows how far distillation has read and lets the
 * user read the rest now.
 */
export function SessionDetail(props: {
  item: MemoryItem;
  /** The beliefs distilled from this session, newest first. */
  beliefs: MemoryItem[];
  readOnly: boolean;
  busy: boolean;
  onOpen: (id: string) => void;
  onDistill: () => void;
}) {
  const { item, beliefs } = props;
  const [tab, setTab] = useState<Tab>('summary');
  const progress = useMemo(() => distillProgress(item.distill), [item.distill]);
  const state = sessionState(item);

  return (
    <div className="session-detail">
      <div className="session-tabs">
        <Segmented
          label="Session view"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'summary', label: 'Summary' },
            { value: 'beliefs', label: `Beliefs ${beliefs.length}` },
            { value: 'conversation', label: 'Conversation' },
          ]}
        />
      </div>

      {tab === 'summary' ? (
        <>
          {item.sessionSummary ? (
            <section className="session-recap-card">
              <h3>{item.sessionTitle || 'Session summary'}</h3>
              <p>{item.sessionSummary}</p>
            </section>
          ) : (
            <p className="dim-faint">
              No summary yet. It is written the first time this session is distilled.
            </p>
          )}
          <DistillPanel
            item={item}
            state={state}
            progress={progress}
            readOnly={props.readOnly}
            busy={props.busy}
            onDistill={props.onDistill}
          />
        </>
      ) : null}

      {tab === 'beliefs' ? (
        beliefs.length === 0 ? (
          <p className="dim-faint">
            No beliefs from this session yet.
            {state === 'new' ? ' Distill it from the Summary tab.' : ''}
          </p>
        ) : (
          <ul className="mem-list">
            {beliefs.map((b) => (
              <li key={b.id}>
                <button
                  type="button"
                  className="mem-row compact"
                  onClick={() => props.onOpen(b.id)}
                >
                  <span className="mem-row-head">
                    {b.derived?.importance !== undefined ? (
                      <Tip tip={'Score set when it was distilled'}>
                        <span className="lin-n">{b.derived.importance}</span>
                      </Tip>
                    ) : null}
                    <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden />
                  </span>
                  <span className="mem-row-text">{memoryHeading(b.content, b.title)}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : null}

      {tab === 'conversation' ? <MemoryView item={item} /> : null}
    </div>
  );
}

/** How much of the session has been read, with the one action that reads the rest. */
function DistillPanel(props: {
  item: MemoryItem;
  state: ReturnType<typeof sessionState>;
  progress: ReturnType<typeof distillProgress>;
  readOnly: boolean;
  busy: boolean;
  onDistill: () => void;
}) {
  const { item, state, progress } = props;
  if (!progress) return null;
  const never = !item.distill?.at;
  return (
    <section className="distill-panel" aria-label="Distillation">
      <div className="distill-head">
        <h3>Distillation</h3>
        <span className="dim">
          {never ? 'Not distilled yet' : `Last read ${timeAgo(Date.parse(item.distill?.at ?? ''))}`}
        </span>
      </div>
      <div
        className="distill-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.pct}
      >
        <span style={{ width: `${progress.pct}%` }} />
      </div>
      <p className="dim distill-note">
        {state === 'done'
          ? `Everything so far is folded in (${count(item.distill?.total ?? 0)} characters). The next turns are read as they arrive.`
          : never
            ? `${count(progress.unread)} characters waiting. Nothing has been read yet.`
            : `${count(progress.unread)} new characters since the last read. Only that part is read, not the whole session again.`}
      </p>
      {state === 'new' ? (
        <Button
          size="sm"
          icon={props.busy ? Loader2 : RefreshCw}
          disabled={props.readOnly || props.busy}
          onClick={props.onDistill}
        >
          {props.busy ? 'Distilling' : never ? 'Distill now' : 'Distill new part'}
        </Button>
      ) : null}
    </section>
  );
}
