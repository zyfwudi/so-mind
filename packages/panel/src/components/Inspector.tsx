import { ArrowUpRight, Link2Off } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { MemoryItem, NoteLinks, SharingSpec } from '../api/types';
import { AccessPanel } from './AccessPanel';
import { LocalGraph } from './LocalGraph';
import { Button, Chip } from './ui/primitives';
import { SelectField } from './ui/select';
import { Tip } from './ui/tip';

/** Right-hand pane of the notes workspace: links, tags, folder and details. */
export function Inspector(props: {
  note: MemoryItem;
  links?: NoteLinks;
  folders: string[];
  onOpen: (id: string) => void;
  onMove: (folder: string) => void;
  onTag: (tag: string) => void;
  onShare: (spec: SharingSpec) => Promise<void>;
  readOnly?: boolean;
}) {
  const { note, links } = props;
  const [folder, setFolder] = useState(note.folder);
  useEffect(() => setFolder(note.folder), [note.folder]);

  const rows: Array<[string, string | undefined]> = [
    ['Source', note.sourceUri],
    ['Agent', note.agentId],
    ['Owner', note.ownerUserId],
    ['Derived from', note.sourceIds.length > 0 ? `${note.sourceIds.length} source(s)` : undefined],
    ['Updated', note.updatedAt ? new Date(note.updatedAt).toLocaleString() : undefined],
    ['ID', note.id],
  ];

  return (
    <div className="inspector">
      <AccessPanel note={note} onShare={props.onShare} readOnly={props.readOnly} />

      <Section title="Graph">
        <LocalGraph id={note.id} version={note.updatedAt} onOpen={props.onOpen} />
      </Section>

      <Section title="Backlinks" count={links?.backlinks.length}>
        {links && links.backlinks.length > 0 ? (
          <ul className="link-list">
            {links.backlinks.map((b) => (
              <li key={b.id}>
                <button type="button" className="link" onClick={() => props.onOpen(b.id)}>
                  <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden />
                  {b.title}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="dim-faint">No notes link here yet.</p>
        )}
      </Section>

      <Section title="Links" count={links?.outgoing.length}>
        {links && links.outgoing.length > 0 ? (
          <ul className="link-list">
            {links.outgoing.map((o) => (
              <li key={o.title}>
                {o.id ? (
                  <button
                    type="button"
                    className="link"
                    onClick={() => props.onOpen(o.id as string)}
                  >
                    <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden />
                    {o.title}
                  </button>
                ) : (
                  <Tip tip={'No note with this title'}>
                    <span className="link missing">
                      <Link2Off size={13} strokeWidth={1.75} aria-hidden />
                      {o.title}
                    </span>
                  </Tip>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="dim-faint">Use [[Title]] to link notes.</p>
        )}
      </Section>

      {note.tags.length > 0 ? (
        <Section title="Tags">
          <div className="chips">
            {note.tags.map((t) => (
              <Chip key={t} onClick={() => props.onTag(t)}>
                #{t}
              </Chip>
            ))}
          </div>
        </Section>
      ) : null}

      {note.editable && !props.readOnly ? (
        <Section title="Folder">
          <div className="row">
            <SelectField
              label="Folder"
              creatable
              clearable
              value={folder}
              placeholder="Unfiled"
              options={props.folders.map((f) => ({ value: f, label: f }))}
              onChange={setFolder}
            />
            <Button
              size="sm"
              disabled={folder.trim() === note.folder}
              onClick={() => props.onMove(folder)}
            >
              Move
            </Button>
          </div>
        </Section>
      ) : null}

      <Section title="Details">
        <dl className="meta">
          {rows
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
      </Section>
    </div>
  );
}

function Section(props: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="side-block">
      <h3>
        {props.title}
        {props.count !== undefined ? <span className="count">{props.count}</span> : null}
      </h3>
      {props.children}
    </section>
  );
}
