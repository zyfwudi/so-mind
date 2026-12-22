import {
  BookMinus,
  BookPlus,
  Eye,
  FilePlus2,
  Lock,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Save,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import type { Facets, MemoryDocument, MemoryItem, NoteLinks, SharingSpec } from '../api/types';
import { DocumentView } from '../components/DocumentView';
import { Editor } from '../components/Editor';
import { type ImportDoc, ImportDialog } from '../components/ImportDialog';
import { Inspector } from '../components/Inspector';
import { MarkdownView } from '../components/MarkdownView';
import { type PageMode, Sidebar, type Scope } from '../components/NoteTree';
import { QuickSwitcher } from '../components/QuickSwitcher';
import { useViewer } from '../lib/useViewer';
import { useFeedback } from '../components/ui/feedback';
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  Segmented,
  Skeleton,
} from '../components/ui/primitives';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const INSPECTOR_KEY = 'so-mind.inspector-open.v2';

type Mode = 'edit' | 'preview';

/**
 * Three panes: tree (left), document (middle), links + details (right). One workspace,
 * two pages: `notes` lists what was written here, `knowledge` lists what agents can recall.
 */
export function Memories({ page }: { page: PageMode }) {
  const base = page === 'notes' ? '/notes' : '/knowledge';
  const { id } = useParams();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const { toast, confirm } = useFeedback();
  const open = useCallback(
    (to?: string) => navigate(to ? `${base}/${encodeURIComponent(to)}` : base),
    [navigate, base],
  );

  const [scope, setScope] = useState<Scope>({ kind: 'all' });
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [facets, setFacets] = useState<Facets>({ folders: [], tags: [], agents: [] });
  const [listed, setListed] = useState(false);

  const [note, setNote] = useState<MemoryItem>();
  const [links, setLinks] = useState<NoteLinks>();
  const [assembled, setAssembled] = useState<MemoryDocument>();
  const [importing, setImporting] = useState(false);
  const [dropped, setDropped] = useState<File[]>([]);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<Mode>('edit');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [switcher, setSwitcher] = useState(false);
  const [inspector, setInspector] = useState(() => (localStorage.getItem(INSPECTOR_KEY) ?? localStorage.getItem('so-memory.inspector-open.v2')) === '1');

  const previewing = useViewer() !== '';
  const dirty = !!note && draft !== note.content;

  useEffect(() => {
    localStorage.setItem(INSPECTOR_KEY, inspector ? '1' : '0');
  }, [inspector]);

  const reload = useCallback(async () => {
    try {
      const [page, f] = await Promise.all([
        api.listMemories({ tracks: ['knowledge'], collapse: 'sections', limit: 200 }),
        api.facets(['knowledge']),
      ]);
      setItems(page.items);
      setFacets(f);
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setListed(true);
    }
  }, [toast]);

  const viewerId = useViewer();
  // biome-ignore lint/correctness/useExhaustiveDependencies: switching viewer must refetch
  useEffect(() => {
    void reload();
  }, [reload, viewerId]);

  // Load the selected note (and its links) whenever the route id changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: switching viewer must refetch
  useEffect(() => {
    if (!id) {
      setNote(undefined);
      setLinks(undefined);
      setAssembled(undefined);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const [n, l, d] = await Promise.all([
          api.getMemory(id),
          api.memoryLinks(id).catch(() => undefined),
          api.memoryDocument(id).catch(() => undefined),
        ]);
        if (cancelled) return;
        setNote(n);
        setDraft(n.content);
        setLinks(l);
        // Only an imported, multi-chunk document gets the assembled view.
        setAssembled(d && d.chunks.length > 1 ? d : undefined);
        setMode(n.editable ? 'edit' : 'preview');
      } catch (e) {
        if (!cancelled) {
          setNote(undefined);
          toast('error', errMsg(e));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, toast, viewerId]);

  // A note and a knowledge document live on different pages; follow the open item to its own.
  useEffect(() => {
    if (!note || note.id !== id) return;
    if (page === 'notes' && note.kind !== 'note') {
      navigate(`/knowledge/${encodeURIComponent(note.id)}`, { replace: true });
    } else if (page === 'knowledge' && note.draft) {
      navigate(`/notes/${encodeURIComponent(note.id)}`, { replace: true });
    }
  }, [note, id, page, navigate]);

  /** Run `go` now, or after the user agrees to drop unsaved edits. */
  const guard = useCallback(
    async (go: () => void) => {
      if (
        !dirty ||
        (await confirm({
          title: 'Discard unsaved changes?',
          body: 'Your edits to this note have not been saved.',
          confirmLabel: 'Discard',
          danger: true,
        }))
      ) {
        go();
      }
    },
    [dirty, confirm],
  );

  const save = useCallback(async () => {
    if (!note?.editable || draft === note.content) return;
    setBusy(true);
    try {
      const saved = await api.updateMemory(note.id, { content: draft });
      setNote(saved);
      setDraft(saved.content);
      setLinks(await api.memoryLinks(saved.id).catch(() => undefined));
      toast('success', 'Saved');
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }, [note, draft, reload, toast]);

  const createNote = useCallback(
    (folder?: string) =>
      guard(async () => {
        try {
          const created = await api.createNote({
            content: '# Untitled\n\n',
            draft: true,
            ...(folder ? { folder } : {}),
          });
          await reload();
          open(created.id);
        } catch (e) {
          toast('error', errMsg(e));
        }
      }),
    [guard, reload, open, toast],
  );

  // The sidebar's "New note" button navigates here with `?new=1`. Consume the flag
  // first so a reload (or StrictMode's second effect run) cannot create a second note.
  // A ref (not state) is what survives StrictMode's mount / unmount / mount in dev.
  const wantsNew = search.get('new') === '1';
  const creating = useRef(false);
  useEffect(() => {
    if (!wantsNew) {
      creating.current = false;
      return;
    }
    if (creating.current) return;
    creating.current = true;
    setSearch({}, { replace: true });
    void createNote();
  }, [wantsNew, setSearch, createNote]);

  async function remove() {
    if (!note) return;
    const ok = await confirm({
      title: `Delete “${note.title}”?`,
      body: 'This removes it from the store and its search indexes. It cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteMemory(note.id);
      open();
      toast('success', 'Deleted');
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  async function moveTo(folder: string) {
    if (!note) return;
    try {
      setNote(await api.updateMemory(note.id, { folder }));
      toast('success', folder.trim() ? `Moved to ${folder.trim()}` : 'Moved to top level');
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  /** Replace who can read the open note. Failures stay on screen as a toast; the form keeps its input. */
  async function share(spec: SharingSpec) {
    if (!note) return;
    try {
      setNote(await api.setSharing(note.id, spec));
      toast('success', spec.visibility === 'private' ? 'Now private' : 'Sharing updated');
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  /** Import files or pasted text; the dialog's checkbox decides whether agents may recall them. */
  async function importDocs(docs: ImportDoc[], addToKnowledge: boolean) {
    setBusy(true);
    const failures: string[] = [];
    let first: string | undefined;
    try {
      for (const d of docs) {
        const r = await api.ingestKnowledge({
          ...d,
          ...(addToKnowledge || page === 'knowledge' ? {} : { draft: true }),
        });
        first ??= r.documentIds[0];
        failures.push(...r.errors.map((x) => x.message));
      }
      if (failures.length > 0) {
        toast('error', failures[0] ?? 'Import failed');
      } else {
        const n = docs.length;
        toast(
          'success',
          addToKnowledge
            ? `Added ${n} document${n === 1 ? '' : 's'} to the knowledge line`
            : `Imported ${n} as note${n === 1 ? '' : 's'}`,
        );
        setImporting(false);
        setDropped([]);
        if (first) open(first);
      }
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
      await reload();
    }
  }

  // Other pages link here with `?import=1` to open the dialog.
  const wantsImport = search.get('import') === '1';
  useEffect(() => {
    if (!wantsImport) return;
    setSearch({}, { replace: true });
    setImporting(true);
  }, [wantsImport, setSearch]);

  /** Flip the open note in or out of what agents recall. */
  async function setInKnowledge(inKnowledge: boolean) {
    if (!note) return;
    try {
      setNote(await api.updateMemory(note.id, { draft: !inKnowledge }));
      toast(
        'success',
        inKnowledge ? 'Added to the knowledge line' : 'Removed from the knowledge line',
      );
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  /** `[[Title]]` in the preview → open the note it resolves to. */
  const openByTitle = useCallback(
    (title: string) => {
      const key = title.trim().toLowerCase();
      const target = links?.outgoing.find((o) => o.title.trim().toLowerCase() === key)?.id;
      if (target) void guard(() => open(target));
    },
    [links, guard, open],
  );
  // Titles a `[[` can complete to: notes and documents, each once, the open note excluded.
  const linkTitles = useMemo(
    () => [...new Set(items.filter((m) => !m.superseded && m.id !== note?.id).map((m) => m.title))],
    [items, note?.id],
  );
  const resolved = useMemo(
    () =>
      new Set((links?.outgoing ?? []).filter((o) => o.id).map((o) => o.title.trim().toLowerCase())),
    [links],
  );

  // Cmd/Ctrl+K opens the quick switcher.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSwitcher(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The browser's own prompt is the only way to guard a tab close.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  return (
    <div className={inspector ? 'notes' : 'notes no-inspector'}>
      <Sidebar
        items={items}
        facets={facets}
        scope={scope}
        onScope={setScope}
        activeId={id}
        onOpen={(to) => void guard(() => open(to))}
        readOnly={previewing}
        onNew={(folder) => void createNote(folder)}
        mode={page}
        activeRowId={assembled?.chunks[0]?.id}
        onImport={() => setImporting(true)}
        onSearch={() => setSwitcher(true)}
      />

      <section className="doc">
        {note ? (
          <>
            <header className="doc-bar">
              <div className="doc-crumb">
                {note.kind === 'note' ? (
                  <Badge tone={note.draft ? 'neutral' : 'knowledge'}>
                    {note.draft ? 'Draft' : 'In knowledge'}
                  </Badge>
                ) : (
                  <Badge tone={note.track}>{note.track}</Badge>
                )}
                <Badge>{note.layer}</Badge>
                {note.folder ? <span className="dim">{note.folder}</span> : null}
                {dirty ? <span className="dirty">Unsaved</span> : null}
                {note.editable && !previewing ? null : (
                  <span className="dim doc-lock">
                    <Lock size={12} strokeWidth={1.75} aria-hidden /> Read-only
                  </span>
                )}
              </div>
              <div className="doc-actions">
                <Segmented<Mode>
                  label="View"
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'edit', label: 'Edit', disabled: !note.editable || previewing },
                    { value: 'preview', label: 'Preview' },
                  ]}
                />
                {note.kind === 'note' && note.editable ? (
                  <Button
                    size="sm"
                    icon={note.draft ? BookPlus : BookMinus}
                    disabled={previewing || dirty}
                    title={dirty ? 'Save your edits first' : undefined}
                    onClick={() => void setInKnowledge(note.draft)}
                  >
                    {note.draft ? 'Add to knowledge' : 'Remove from knowledge'}
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  icon={Save}
                  disabled={!dirty || busy || previewing}
                  onClick={() => void save()}
                >
                  {busy ? 'Saving…' : 'Save'}
                </Button>
                <IconButton
                  icon={Trash2}
                  label="Delete"
                  disabled={previewing}
                  onClick={() => void remove()}
                />
                <IconButton
                  icon={inspector ? PanelRightClose : PanelRightOpen}
                  label={inspector ? 'Hide details' : 'Show details'}
                  onClick={() => setInspector((v) => !v)}
                />
              </div>
            </header>
            {note.editNote ? (
              <div className={note.editable ? 'doc-note' : 'doc-note locked'}>{note.editNote}</div>
            ) : null}
            <div className="doc-body">
              {mode === 'edit' && note.editable && !previewing ? (
                <Editor
                  value={draft}
                  docKey={note.id}
                  linkTitles={linkTitles}
                  onChange={setDraft}
                  onSave={() => void save()}
                />
              ) : assembled ? (
                <DocumentView doc={assembled} resolved={resolved} onOpenLink={openByTitle} />
              ) : (
                <article className="preview">
                  <MarkdownView source={draft} resolved={resolved} onOpenLink={openByTitle} />
                </article>
              )}
            </div>
          </>
        ) : loading ? (
          <div className="doc-loading">
            <Skeleton lines={5} />
          </div>
        ) : (
          <EmptyState
            icon={listed && items.length === 0 ? FilePlus2 : Pencil}
            title={
              page === 'notes'
                ? listed && items.length === 0
                  ? 'Start your notebook'
                  : 'Pick a note'
                : 'Pick a document'
            }
            hint={
              page === 'notes'
                ? 'Notes stay in this panel until you add them to the knowledge line. Choose one from the sidebar, or search with ⌘K.'
                : 'Everything here is recalled by your agents next to their own conversations. Choose one from the sidebar, or import documents.'
            }
            action={
              <div className="row">
                {page === 'notes' ? (
                  <Button variant="primary" icon={FilePlus2} onClick={() => void createNote()}>
                    New note
                  </Button>
                ) : null}
                <Button
                  variant={page === 'notes' ? 'default' : 'primary'}
                  icon={Upload}
                  disabled={previewing}
                  onClick={() => setImporting(true)}
                >
                  {page === 'notes' ? 'Import notes' : 'Import documents'}
                </Button>
                <Button icon={Eye} onClick={() => setSwitcher(true)}>
                  Search
                </Button>
              </div>
            }
          />
        )}
      </section>

      {inspector ? (
        <aside className="notes-side" aria-label="Details">
          {note ? (
            <Inspector
              note={note}
              links={links}
              folders={facets.folders.map((f) => f.path)}
              onOpen={(to) => void guard(() => open(to))}
              onMove={(f) => void moveTo(f)}
              onTag={(tag) => setScope({ kind: 'tag', tag })}
              onShare={share}
              readOnly={previewing}
            />
          ) : (
            <p className="dim-faint side-empty">Links and details appear here.</p>
          )}
        </aside>
      ) : null}

      {importing ? (
        <ImportDialog
          choice={page === 'notes'}
          initialFiles={dropped}
          busy={busy}
          onCancel={() => {
            setImporting(false);
            setDropped([]);
          }}
          onError={(m) => toast('error', m)}
          onImport={(docs, add) => void importDocs(docs, add)}
        />
      ) : null}

      {switcher ? (
        <QuickSwitcher
          scope={page}
          onClose={() => setSwitcher(false)}
          onPick={(to) => {
            setSwitcher(false);
            void guard(() => open(to));
          }}
        />
      ) : null}
    </div>
  );
}
