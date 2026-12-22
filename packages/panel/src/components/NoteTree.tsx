import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Lock,
  Plus,
  Search,
  Upload,
  Users,
} from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import type { Facets, MemoryItem } from '../api/types';
import { TIER_LABEL } from '../lib/access';
import { Button, Chip, IconButton } from './ui/primitives';
import { Tip } from './ui/tip';

/**
 * `notes`: what was written here. `knowledge`: everything agents can recall from the
 * knowledge line, i.e. imported documents plus notes that were added to it.
 */
export type PageMode = 'notes' | 'knowledge';
const isNote = (m: MemoryItem) => m.kind === 'note';
const NO_OLDER = new Map<string, MemoryItem[]>();

/** Superseded versions of an imported source, newest first, keyed by `sourceUri`. */
function olderBySource(items: MemoryItem[]): Map<string, MemoryItem[]> {
  const out = new Map<string, MemoryItem[]>();
  for (const m of items) {
    if (!m.superseded || !m.sourceUri) continue;
    out.set(m.sourceUri, [...(out.get(m.sourceUri) ?? []), m]);
  }
  for (const list of out.values()) list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return out;
}

/** Conversations live on their own page, so this tree only ever narrows by tag. */
export type Scope = { kind: 'all' } | { kind: 'tag'; tag: string };

function inScope(m: MemoryItem, s: Scope): boolean {
  if (m.superseded) return false;
  return s.kind === 'all' || m.tags.includes(s.tag);
}

interface FolderNode {
  name: string;
  path: string;
  children: Map<string, FolderNode>;
  notes: MemoryItem[];
}

/** Nest notes by their `a/b/c` folder path; unfiled notes sit at the root. */
function buildTree(items: MemoryItem[]): FolderNode {
  const root: FolderNode = { name: '', path: '', children: new Map(), notes: [] };
  for (const m of items) {
    let node = root;
    for (const part of m.folder ? m.folder.split('/') : []) {
      const path = node.path ? `${node.path}/${part}` : part;
      let next = node.children.get(part);
      if (!next) {
        next = { name: part, path, children: new Map(), notes: [] };
        node.children.set(part, next);
      }
      node = next;
    }
    node.notes.push(m);
  }
  return root;
}

export function Sidebar(props: {
  items: MemoryItem[];
  facets: Facets;
  scope: Scope;
  onScope: (s: Scope) => void;
  activeId?: string;
  onOpen: (id: string) => void;
  onNew: (folder?: string) => void;
  onImport: () => void;
  onSearch: () => void;
  mode: PageMode;
  /** Row that stands for the open document when the open id is one of its later sections. */
  activeRowId?: string;
  /** Previewing another agent: nothing here may write. */
  readOnly?: boolean;
}) {
  const notesPage = props.mode === 'notes';
  const live = useMemo(
    () => props.items.filter((m) => inScope(m, props.scope)),
    [props.items, props.scope],
  );
  const visible = useMemo(
    () => live.filter((m) => (notesPage ? isNote(m) : !m.draft)),
    [live, notesPage],
  );
  const older = useMemo(() => olderBySource(props.items), [props.items]);
  const tree = useMemo(() => buildTree(visible), [visible]);

  return (
    <aside className="tree" aria-label="Notes">
      <div className="tree-head">
        <div className="tree-search">
          <button type="button" className="search-field" onClick={props.onSearch}>
            <Search size={14} strokeWidth={1.75} aria-hidden />
            <span>Search</span>
            <kbd>⌘K</kbd>
          </button>
        </div>
        <div className="tree-actions">
          {notesPage ? (
            <Button size="sm" icon={Plus} disabled={props.readOnly} onClick={() => props.onNew()}>
              New note
            </Button>
          ) : null}
          <Button
            size="sm"
            icon={Upload}
            variant={notesPage ? 'default' : 'primary'}
            disabled={props.readOnly}
            onClick={props.onImport}
          >
            {notesPage ? 'Import notes' : 'Import documents'}
          </Button>
        </div>
        <h2 className="tree-title">
          {notesPage ? 'Notes' : 'Knowledge'} <span className="count">{visible.length}</span>
        </h2>
      </div>

      <div className="tree-scroll">
        <FolderView
          node={tree}
          depth={0}
          {...props}
          canCreate={notesPage}
          older={notesPage ? NO_OLDER : older}
        />
        {visible.length === 0 ? (
          <p className="dim tree-empty">
            {props.scope.kind === 'tag'
              ? `Nothing tagged #${props.scope.tag}.`
              : notesPage
                ? 'No notes yet.'
                : 'Nothing in the knowledge line yet. Import documents above.'}
          </p>
        ) : null}
      </div>

      {props.facets.tags.length > 0 ? (
        <div className="tree-tags">
          <h3>Tags</h3>
          <div className="chips">
            {props.facets.tags.slice(0, 24).map((t) => (
              <Chip
                key={t.tag}
                active={props.scope.kind === 'tag' && props.scope.tag === t.tag}
                onClick={() =>
                  props.onScope(
                    props.scope.kind === 'tag' && props.scope.tag === t.tag
                      ? { kind: 'all' }
                      : { kind: 'tag', tag: t.tag },
                  )
                }
              >
                #{t.tag} <span className="n">{t.count}</span>
              </Chip>
            ))}
          </div>
        </div>
      ) : null}
    </aside>
  );
}

function FolderView(props: {
  node: FolderNode;
  depth: number;
  activeId?: string;
  activeRowId?: string;
  canCreate: boolean;
  /** Replaced versions of each imported source, shown under the live row. */
  older: Map<string, MemoryItem[]>;
  onOpen: (id: string) => void;
  onNew: (folder?: string) => void;
}) {
  const { node, depth } = props;
  const [collapsed, setCollapsed] = useState(false);
  const [openUris, setOpenUris] = useState<Set<string>>(new Set());
  const folders = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name));
  const pad = { paddingLeft: `calc(var(--row-pad) + ${depth} * var(--tree-step))` };

  const toggleUri = (uri: string) =>
    setOpenUris((s) => {
      const next = new Set(s);
      next.has(uri) ? next.delete(uri) : next.add(uri);
      return next;
    });

  const body = (
    <>
      {folders.map((f) => (
        <FolderView key={f.path} {...props} node={f} depth={depth + 1} />
      ))}
      {node.notes.map((m) => {
        const versions = (m.sourceUri ? props.older.get(m.sourceUri) : undefined) ?? [];
        const showOlder = !!m.sourceUri && openUris.has(m.sourceUri);
        const current = m.id === props.activeId || m.id === props.activeRowId;
        return (
          <Fragment key={m.id}>
            <div className={current ? 'leaf-row active' : 'leaf-row'}>
              <Tip
                tip={`${m.editable ? m.title : `${m.title} (read-only)`} · ${TIER_LABEL[m.sharing.tier]}`}
              >
                <button
                  type="button"
                  className={current ? 'leaf active' : 'leaf'}
                  style={pad}
                  onClick={() => props.onOpen(m.id)}
                >
                  <FileText
                    size={14}
                    strokeWidth={1.6}
                    className="leaf-icon knowledge"
                    aria-hidden
                  />
                  <span className="leaf-title">{m.title}</span>
                  {m.sections ? <span className="leaf-count">{m.sections}</span> : null}
                  {m.draft ? <span className="leaf-draft">draft</span> : null}
                  {m.sharing.tier === 'private' ? null : (
                    <Users
                      size={11}
                      strokeWidth={1.75}
                      className="leaf-share"
                      aria-label={`Shared: ${TIER_LABEL[m.sharing.tier]}`}
                    />
                  )}
                  {m.editable ? null : (
                    <Lock
                      size={11}
                      strokeWidth={1.75}
                      className="leaf-lock"
                      aria-label="Read-only"
                    />
                  )}
                </button>
              </Tip>
              {versions.length > 0 && m.sourceUri ? (
                <Tip tip={`${versions.length} replaced version${versions.length === 1 ? '' : 's'}`}>
                  <button
                    type="button"
                    className="leaf-older"
                    aria-expanded={showOlder}
                    onClick={() => toggleUri(m.sourceUri as string)}
                  >
                    {showOlder ? (
                      <ChevronDown size={12} aria-hidden />
                    ) : (
                      <ChevronRight size={12} aria-hidden />
                    )}
                    {versions.length}
                  </button>
                </Tip>
              ) : null}
            </div>
            {showOlder
              ? versions.map((v) => (
                  <Tip
                    key={v.id}
                    tip={'Replaced by a newer import of the same file. Agents no longer recall it.'}
                  >
                    <button
                      type="button"
                      className={v.id === props.activeId ? 'leaf older active' : 'leaf older'}
                      style={{
                        paddingLeft: `calc(var(--row-pad) + ${depth + 1} * var(--tree-step))`,
                      }}
                      onClick={() => props.onOpen(v.id)}
                    >
                      <span className="leaf-draft">replaced</span>
                      <span className="leaf-title">{v.title}</span>
                      {v.sections ? <span className="leaf-count">{v.sections}</span> : null}
                    </button>
                  </Tip>
                ))
              : null}
          </Fragment>
        );
      })}
    </>
  );

  if (depth === 0) return body;
  return (
    <div>
      <div
        className="folder"
        style={{ paddingLeft: `calc(var(--row-pad) + ${depth - 1} * var(--tree-step))` }}
      >
        <button type="button" className="folder-name" onClick={() => setCollapsed((c) => !c)}>
          {collapsed ? (
            <ChevronRight size={13} strokeWidth={1.75} aria-hidden />
          ) : (
            <ChevronDown size={13} strokeWidth={1.75} aria-hidden />
          )}
          <Folder size={14} strokeWidth={1.6} aria-hidden />
          <span>{node.name}</span>
        </button>
        {props.canCreate ? (
          <IconButton
            icon={Plus}
            size={13}
            label={`New note in ${node.path}`}
            className="folder-add"
            onClick={() => props.onNew(node.path)}
          />
        ) : null}
      </div>
      {collapsed ? null : body}
    </div>
  );
}
