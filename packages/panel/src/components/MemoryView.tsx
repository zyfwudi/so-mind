import { Bot, Check, Clock, FileSearch, Terminal, User, Wrench } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { MemoryItem } from '../api/types';
import { type Evidence, evidenceSummary, inHappenedOrder, parseEvidence } from '../lib/evidence';
import { count, timeAgo } from '../lib/format';
import { Badge } from './ui/primitives';

/** Reads one conversation memory the way its shape suggests, instead of dumping its text. */
export function MemoryView({ item }: { item: MemoryItem }) {
  if (item.layer === 'L0') return <EvidenceView text={item.content} />;
  if (item.layer === 'L1') return <BeliefView item={item} />;
  return <ProfileView item={item} />;
}

// --- L0: evidence ----------------------------------------------------------

function EvidenceView({ text }: { text: string }) {
  const ev = useMemo(() => parseEvidence(text), [text]);
  switch (ev.kind) {
    case 'tool':
      return <ToolCard ev={ev} />;
    case 'qa':
      return (
        <div className="chat">
          {ev.question ? <Bubble who="user" text={ev.question} /> : null}
          <Bubble who="assistant" text={ev.answer} />
        </div>
      );
    case 'turns':
      return (
        <div className="chat">
          {inHappenedOrder(ev.turns).map((t, i) =>
            t.role === 'tool' ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: turns have no id and never reorder
              <ToolLines key={i} text={t.text} />
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: turns have no id and never reorder
              <Bubble key={i} who={t.role} text={t.text} />
            ),
          )}
        </div>
      );
    case 'text':
      return <pre className="plain-text">{ev.text}</pre>;
  }
}

function ToolCard({ ev }: { ev: Extract<Evidence, { kind: 'tool' }> }) {
  const fields =
    ev.inputJson && typeof ev.inputJson === 'object' && !Array.isArray(ev.inputJson)
      ? Object.entries(ev.inputJson as Record<string, unknown>)
      : [];
  return (
    <div className="tool-card">
      <div className="tool-head">
        <Wrench size={14} strokeWidth={1.75} aria-hidden />
        <strong>{ev.tool}</strong>
        <span className="dim-faint">tool call</span>
      </div>
      {fields.length > 0 ? (
        <dl className="tool-fields">
          {fields.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{typeof v === 'string' ? v : JSON.stringify(v)}</dd>
            </div>
          ))}
        </dl>
      ) : ev.input ? (
        <pre className="tool-io">{ev.input}</pre>
      ) : null}
      {ev.output ? (
        <div className="tool-out">
          <span className="tool-out-label">
            <Terminal size={12} strokeWidth={1.75} aria-hidden /> Result
          </span>
          <ExpandableText text={ev.output} lines={8} mono />
        </div>
      ) : null}
    </div>
  );
}

/** What the agent did in a turn: one line per tool call, as a compact card between prompt and reply. */
function ToolLines({ text }: { text: string }) {
  const lines = text.split('\n').filter((l) => l.trim());
  return (
    <div className="tool-lines">
      <span className="tool-lines-head">
        <Wrench size={12} strokeWidth={1.75} aria-hidden /> Did
      </span>
      <ul>
        {lines.map((l, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines have no id and never reorder
          <li key={i}>{l}</li>
        ))}
      </ul>
    </div>
  );
}

const ROLE: Record<string, { label: string; icon: typeof User; side: 'me' | 'them' }> = {
  user: { label: 'You', icon: User, side: 'me' },
  human: { label: 'You', icon: User, side: 'me' },
  assistant: { label: 'Agent', icon: Bot, side: 'them' },
  ai: { label: 'Agent', icon: Bot, side: 'them' },
  system: { label: 'System', icon: FileSearch, side: 'them' },
  tool: { label: 'Tool', icon: Wrench, side: 'them' },
};

function Bubble({ who, text }: { who: string; text: string }) {
  const r = ROLE[who] ?? { label: who, icon: Bot, side: 'them' as const };
  const Icon = r.icon;
  return (
    <div className={`bubble bubble-${r.side}`}>
      <span className="bubble-who">
        <Icon size={12} strokeWidth={1.75} aria-hidden /> {r.label}
      </span>
      <ExpandableText text={text} lines={14} />
    </div>
  );
}

/** Long text is clamped to a few lines with a toggle, so one big tool output cannot bury the page. */
function ExpandableText({ text, lines, mono }: { text: string; lines: number; mono?: boolean }) {
  const [open, setOpen] = useState(false);
  const long = text.split('\n').length > lines || text.length > lines * 120;
  return (
    <>
      <div
        className={mono ? 'clamp-text mono' : 'clamp-text'}
        style={open || !long ? undefined : ({ '--clamp-lines': lines } as React.CSSProperties)}
        data-clamped={long && !open ? '1' : undefined}
      >
        {text}
      </div>
      {long ? (
        <button type="button" className="link-btn" onClick={() => setOpen((v) => !v)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      ) : null}
    </>
  );
}

// --- L1: belief ------------------------------------------------------------

function BeliefView({ item }: { item: MemoryItem }) {
  const d = item.derived;
  return (
    <div className="belief">
      <blockquote className="belief-claim">{item.content}</blockquote>
      <div className="belief-facts">
        <Fact
          label="Evidence"
          value={d ? count(d.proofCount) : String(item.sourceIds.length)}
          note="pieces it rests on"
        />
        <Fact label="Sessions" value={d ? count(d.sessionCount) : '–'} note="it was seen in" />
        {d?.importance !== undefined ? (
          <Fact
            label="Score"
            value={`${d.importance}`}
            note="out of 100, set when it was distilled"
          />
        ) : null}
        <Fact
          label="Trust"
          value={d?.trust === 'untrusted' ? 'Untrusted' : 'Trusted'}
          note={d?.trust === 'untrusted' ? 'only from untrusted sources' : 'from trusted sources'}
          tone={d?.trust === 'untrusted' ? 'warn' : undefined}
        />
      </div>
      <History history={d?.history ?? []} current={item.content} />
    </div>
  );
}

function Fact(props: { label: string; value: string; note: string; tone?: 'warn' }) {
  return (
    <div className={props.tone === 'warn' ? 'fact warn' : 'fact'}>
      <span className="fact-label">{props.label}</span>
      <span className="fact-value">{props.value}</span>
      <span className="fact-note">{props.note}</span>
    </div>
  );
}

/** Earlier wordings, newest first, so a change reads as a short timeline ending at today's text. */
function History({
  history,
  current,
}: {
  history: NonNullable<MemoryItem['derived']>['history'];
  current: string;
}) {
  if (history.length === 0)
    return <p className="dim-faint belief-once">Never rewritten since it was first distilled.</p>;
  const past = [...history].reverse();
  return (
    <section className="timeline">
      <h3>
        <Clock size={12} strokeWidth={1.75} aria-hidden /> How it changed
      </h3>
      <ol>
        <li className="now">
          <span className="dot" />
          <div>
            <span className="when">Now</span>
            <p>{current}</p>
          </div>
        </li>
        {past.map((h) => (
          <li key={`${h.at}-${h.content.slice(0, 24)}`}>
            <span className="dot" />
            <div>
              <span className="when">
                {h.at ? timeAgo(Date.parse(h.at)) : 'Earlier'}
                {h.edited ? ' · edited by hand' : ''}
              </span>
              <p>{h.content}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

// --- L2: profile -----------------------------------------------------------

/**
 * A profile is prose or a list written by a summariser. Lines that start with a
 * bullet or number become chips-in-rows; a leading `Label:` becomes a field name.
 * Anything it cannot read as a list stays as paragraphs.
 */
function ProfileView({ item }: { item: MemoryItem }) {
  const d = item.derived;
  const blocks = useMemo(() => parseProfile(item.content), [item.content]);
  return (
    <div className="profile">
      <div className="profile-meta">
        {d?.scope ? <Badge>{d.scope === 'user' ? 'About you' : 'About this agent'}</Badge> : null}
        {d?.stale ? (
          <Badge tone="warning">Out of date</Badge>
        ) : (
          <Badge tone="accent">
            <Check size={11} aria-hidden /> Current
          </Badge>
        )}
        {d ? (
          <span className="dim">Built from {count(d.proofCount)} pieces of evidence</span>
        ) : null}
      </div>
      {blocks.map((b, i) =>
        b.kind === 'list' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parsed blocks have no id and never reorder
          <ul key={i} className="profile-list">
            {b.rows.map((r) => (
              <li key={r.text}>
                {r.label ? <span className="profile-key">{r.label}</span> : null}
                <span>{r.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: parsed blocks have no id and never reorder
          <p key={i} className="profile-p">
            {b.text}
          </p>
        ),
      )}
      <History history={d?.history ?? []} current={item.content} />
    </div>
  );
}

type ProfileBlock =
  | { kind: 'p'; text: string }
  | { kind: 'list'; rows: Array<{ label?: string; text: string }> };

/**
 * Blocks of a profile. A bullet or numbered line starts a row; the lines under it
 * (until a blank line or the next bullet) continue that row, so a multi-line
 * entry stays one row. A row that is really a tool call or Q/A is shown as its
 * one-line summary rather than as raw capture text.
 */
export function parseProfile(content: string): ProfileBlock[] {
  const blocks: ProfileBlock[] = [];
  const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/;
  let row: string[] | undefined;
  const flush = () => {
    if (!row) return;
    const text = row.join('\n').trim();
    row = undefined;
    if (!text) return;
    const ev = parseEvidence(text);
    const shown = ev.kind === 'text' ? text : evidenceSummary(ev);
    const kv = ev.kind === 'text' ? /^([^:：\n]{2,28})[:：]\s+([\s\S]+)$/.exec(shown) : null;
    const out =
      kv && !/^[QA]$/i.test(kv[1] ?? '')
        ? { label: (kv[1] as string).trim(), text: (kv[2] as string).trim() }
        : { text: shown };
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'list') last.rows.push(out);
    else blocks.push({ kind: 'list', rows: [out] });
  };
  for (const raw of content.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    const m = bullet.exec(raw);
    if (!line) {
      flush();
    } else if (m) {
      flush();
      row = [(m[1] ?? '').trim()];
    } else if (row) {
      row.push(line);
    } else {
      blocks.push({ kind: 'p', text: line });
    }
  }
  flush();
  return blocks;
}
