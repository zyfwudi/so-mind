import { Plus } from 'lucide-react';
import type { DragEvent } from 'react';
import { KIND_META, type NodeKind } from '../../lib/chain/graph';
import type { DocumentOption, WorkspaceOption } from '../../lib/chain/plan';
import { KIND_ICON, PALETTE_MIME, type PaletteDrop } from './kinds';
import { Tip } from '../ui/tip';

interface Props {
  workspaces: readonly WorkspaceOption[];
  documents: readonly DocumentOption[];
  loading: boolean;
  /** Sources the canvas already holds, so a project or document is not added twice by accident. */
  used: ReadonlySet<string>;
  disabled: boolean;
  onAdd: (drop: PaletteDrop) => void;
}

const PATH: readonly NodeKind[] = ['recall', 'inject'];

function Item(props: {
  kind: NodeKind;
  title: string;
  meta?: string;
  hint?: string | undefined;
  used?: boolean;
  drop: PaletteDrop;
  disabled: boolean;
  onAdd: (drop: PaletteDrop) => void;
}) {
  const Icon = KIND_ICON[props.kind];
  const onDragStart = (e: DragEvent) => {
    e.dataTransfer.setData(PALETTE_MIME, JSON.stringify(props.drop));
    e.dataTransfer.effectAllowed = 'copy';
  };
  return (
    <Tip tip={props.hint}>
      <li
        className={`chain-pal-item k-${props.kind}`}
        draggable={!props.disabled}
        onDragStart={onDragStart}
      >
        <span className="chain-pal-icon">
          <Icon size={14} strokeWidth={2} aria-hidden />
        </span>
        <span className="chain-pal-text">
          <span className="chain-pal-title">{props.title}</span>
          {props.meta ? <span className="chain-pal-meta">{props.meta}</span> : null}
        </span>
        {props.used ? <span className="chain-pal-used">on canvas</span> : null}
        <Tip tip={'Add to canvas'}>
          <button
            type="button"
            className="chain-pal-add"
            aria-label={`Add ${props.title}`}
            disabled={props.disabled}
            onClick={() => props.onAdd(props.drop)}
          >
            <Plus size={14} strokeWidth={2} aria-hidden />
          </button>
        </Tip>
      </li>
    </Tip>
  );
}

const sessionsMeta = (w: WorkspaceOption) =>
  `${w.sessions} ${w.sessions === 1 ? 'session' : 'sessions'}`;

/** A group heading with a one-line reason, so the split between "handed over" and "found" is visible. */
function Group(props: {
  title: string;
  note: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`chain-pal-group ${props.className ?? ''}`}>
      <h2>{props.title}</h2>
      <p className="chain-pal-note">{props.note}</p>
      <div className="chain-pal-scroll">{props.children}</div>
    </section>
  );
}

/** Left column: what a chain is built from. Each group scrolls on its own. */
export function ChainPalette(props: Props) {
  const { disabled, onAdd } = props;
  const wsItems = props.workspaces.map((w) => ({ key: w.key || '(none)', w }));
  return (
    <aside className="chain-palette" aria-label="Chain parts">
      <Group
        title="Handed over by default"
        note="Put in the context every turn. Switch either to Recall in its settings."
      >
        <ul>
          <Item
            kind="persona"
            title="Persona"
            meta="You, and the profiles you wrote"
            hint={KIND_META.persona.hint}
            used={props.used.has('persona:')}
            drop={{ kind: 'persona' }}
            disabled={disabled}
            onAdd={onAdd}
          />
          {props.workspaces.length === 0 ? null : (
            <Item
              kind="project"
              title="Project description"
              meta="Only for the same project"
              hint={KIND_META.project.hint}
              drop={{ kind: 'project', ref: props.workspaces.find((w) => w.key)?.key ?? '' }}
              disabled={disabled}
              onAdd={onAdd}
            />
          )}
        </ul>
      </Group>

      <Group
        title="Found by the query"
        note="Only there when a query matches it."
        className="sources"
      >
        {props.loading ? (
          <p className="dim-faint chain-pal-none">Loading…</p>
        ) : (
          <ul>
            <Item
              kind="lessons"
              title="Lessons"
              meta="Reusable experience"
              hint={KIND_META.lessons.hint}
              used={props.used.has('lessons:')}
              drop={{ kind: 'lessons' }}
              disabled={disabled}
              onAdd={onAdd}
            />
            {wsItems.map(({ key, w }) => (
              <Item
                key={`ws-${key}`}
                kind="workspace"
                title={w.label}
                meta={`Project memory · ${sessionsMeta(w)}`}
                hint={w.key || 'Sessions recorded without a project'}
                used={props.used.has(`workspace:${w.key}`)}
                drop={{ kind: 'workspace', ref: w.key }}
                disabled={disabled}
                onAdd={onAdd}
              />
            ))}
            {props.workspaces
              .filter((w) => w.key)
              .map((w) => (
                <Item
                  key={`files-${w.key}`}
                  kind="project-docs"
                  title={w.label}
                  meta="Project files (CLAUDE.md, AGENTS.md)"
                  hint={w.key}
                  used={props.used.has(`project-docs:${w.key}`)}
                  drop={{ kind: 'project-docs', ref: w.key }}
                  disabled={disabled}
                  onAdd={onAdd}
                />
              ))}
            {props.documents.map((d) => (
              <Item
                key={d.docId}
                kind="document"
                title={d.name}
                meta={d.sections > 1 ? `Document · ${d.sections} sections` : 'Document'}
                hint={d.folder || undefined}
                used={props.used.has(`document:${d.docId}`)}
                drop={{ kind: 'document', ref: d.docId, name: d.name }}
                disabled={disabled}
                onAdd={onAdd}
              />
            ))}
          </ul>
        )}
      </Group>

      <Group
        title="Read path"
        note="Recall searches what is linked in. Inject is what the agent gets."
      >
        <ul>
          {PATH.map((k) => (
            <Item
              key={k}
              kind={k}
              title={KIND_META[k].label}
              hint={KIND_META[k].hint}
              meta={KIND_META[k].category === 'step' ? 'Step' : 'Output'}
              drop={{ kind: k }}
              disabled={disabled}
              onAdd={onAdd}
            />
          ))}
        </ul>
      </Group>
    </aside>
  );
}
