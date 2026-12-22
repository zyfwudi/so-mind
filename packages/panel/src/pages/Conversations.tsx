import {
  ArrowUpRight,
  MessagesSquare,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useViewer } from '../lib/useViewer';
import { api } from '../api/client';
import type { MemoryItem, MemoryLayer, ProjectInfo, SharingSpec } from '../api/types';
import { AccessPanel } from '../components/AccessPanel';
import { MemoryView } from '../components/MemoryView';
import { ProfileDialog } from '../components/ProfileDialog';
import { ProfileSections } from '../components/ProfileSections';
import { ProjectDetail } from '../components/ProjectDetail';
import { SessionDetail } from '../components/SessionDetail';
import { SessionGroups } from '../components/SessionGroups';
import { useFeedback } from '../components/ui/feedback';
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  PageHeader,
  Skeleton,
} from '../components/ui/primitives';
import { TIER_LABEL } from '../lib/access';
import { evidenceSummary, memoryHeading, parseEvidence } from '../lib/evidence';
import { count, errMsg, timeAgo } from '../lib/format';
import { countPending, groupBeliefsBySession, isSessionRecord } from '../lib/lineage';

const LAYER_COPY: Record<MemoryLayer, { name: string; hint: string }> = {
  L2: { name: 'Profiles', hint: 'Personas and project summaries built from beliefs.' },
  L1: {
    name: 'Beliefs',
    hint: 'Facts merged across sessions. Each one points back at its evidence.',
  },
  L0: { name: 'Evidence', hint: 'The original conversation text, never rewritten.' },
};
const MAX_SOURCES = 12;
const LAYER_LIMIT = 200;
/** Shared with the notes page, so the details pane is open or closed the same way on both. */
const INSPECTOR_KEY = 'so-mind.inspector-open.v2';

/** The heading of an L2 memory: distilled persona, a profile the user wrote, or a lesson. */
function l2Title(m: MemoryItem): string {
  if (m.kind === 'profile') return 'Your profile';
  if (m.kind === 'lesson') return 'Lesson';
  return m.derived?.scope === 'agent' ? 'Agent persona' : 'Your persona';
}

/** Browse what agents captured from conversations, from distilled profiles down to raw evidence. */
export function Conversations() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { toast, confirm } = useFeedback();
  const viewerId = useViewer();
  const previewing = viewerId !== '';

  const [items, setItems] = useState<MemoryItem[]>([]);
  const [totals, setTotals] = useState<Record<MemoryLayer, number>>({ L0: 0, L1: 0, L2: 0 });
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState<MemoryItem>();
  // 'new' writes a profile; 'edit' rewrites the open one. Null = no dialog.
  const [profileDialog, setProfileDialog] = useState<'new' | 'edit' | null>(null);
  // The project whose page is open lives in the URL, so a reload or a shared link keeps it.
  const [search, setSearch] = useSearchParams();
  const project = search.get('project') ?? undefined;
  const [projectInfo, setProjectInfo] = useState<ProjectInfo>();
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectDialog, setProjectDialog] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [distilling, setDistilling] = useState(false);
  const [sources, setSources] = useState<MemoryItem[]>([]);
  const [inspector, setInspector] = useState(() => (localStorage.getItem(INSPECTOR_KEY) ?? localStorage.getItem('so-memory.inspector-open.v2')) === '1');

  useEffect(() => {
    localStorage.setItem(INSPECTOR_KEY, inspector ? '1' : '0');
  }, [inspector]);

  const reload = useCallback(async () => {
    try {
      // One page per layer, so a profile's beliefs and a belief's evidence are all in hand
      // to draw the tree. The cap keeps the top of each layer, newest first.
      const [l2, l1, l0] = await Promise.all(
        (['L2', 'L1', 'L0'] as const).map((l) =>
          api.listMemories({ tracks: ['episodic'], layers: [l], limit: LAYER_LIMIT }),
        ),
      );
      setItems([...(l2?.items ?? []), ...(l1?.items ?? []), ...(l0?.items ?? [])]);
      setTotals({ L0: l0?.total ?? 0, L1: l1?.total ?? 0, L2: l2?.total ?? 0 });
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setLoaded(true);
    }
  }, [toast]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: switching viewer must refetch
  useEffect(() => {
    void reload();
  }, [reload, viewerId]);

  // Open the memory named in the URL, and resolve the evidence it was derived from.
  // biome-ignore lint/correctness/useExhaustiveDependencies: switching viewer must refetch
  useEffect(() => {
    if (!id) {
      setOpen(undefined);
      setSources([]);
      return;
    }
    let live = true;
    (async () => {
      try {
        const m = await api.getMemory(id);
        if (!live) return;
        setOpen(m);
        const found = await Promise.all(
          m.sourceIds.slice(0, MAX_SOURCES).map((s) => api.getMemory(s).catch(() => undefined)),
        );
        if (live) setSources(found.filter((x): x is MemoryItem => !!x));
      } catch (e) {
        if (live) {
          setOpen(undefined);
          toast('error', errMsg(e));
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [id, toast, viewerId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: switching viewer must refetch
  useEffect(() => {
    if (!project) {
      setProjectInfo(undefined);
      return;
    }
    let live = true;
    api
      .getProject(project)
      .then((p) => live && setProjectInfo(p))
      .catch((e) => live && toast('error', errMsg(e)));
    return () => {
      live = false;
    };
  }, [project, toast, viewerId]);

  const openProject = (key: string) =>
    navigate(`/conversations?project=${encodeURIComponent(key)}`);

  async function generateProject() {
    if (!project) return;
    setProjectBusy(true);
    try {
      const out = await api.generateProjectUnderstanding(project);
      setProjectInfo(await api.getProject(project));
      toast('success', out.mode === 'first' ? 'Description generated' : 'Description updated');
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setProjectBusy(false);
    }
  }

  async function saveProject(content: string) {
    if (!project) return;
    setSaving(true);
    try {
      await api.saveProjectUnderstanding(project, content);
      setProjectInfo(await api.getProject(project));
      setProjectDialog(false);
      toast('success', 'Description saved');
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  const go = (to?: string) => {
    if (project) setSearch({}, { replace: true });
    navigate(to ? `/conversations/${encodeURIComponent(to)}` : '/conversations');
  };

  async function remove(m: MemoryItem) {
    const ok = await confirm({
      title: `Delete this ${LAYER_COPY[m.layer].name.toLowerCase().replace(/s$/, '')}?`,
      body:
        m.layer === 'L0'
          ? 'Beliefs built from it are re-derived from the evidence that remains.'
          : 'Its source evidence is kept.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteMemory(m.id);
      toast('success', 'Deleted');
      go();
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  async function saveProfile(content: string) {
    setSaving(true);
    try {
      if (profileDialog === 'edit' && open) {
        const next = await api.updateMemory(open.id, { content });
        setOpen(next);
        toast('success', 'Profile updated');
      } else {
        const made = await api.createProfile(content);
        toast('success', 'Profile saved');
        go(made.id);
      }
      setProfileDialog(null);
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  /** Fold new facts about you into the distilled profile now, and open it. */
  async function rebuild() {
    setRebuilding(true);
    try {
      const out = await api.rebuildProfile();
      if (out.item) {
        toast('success', out.mode === 'first' ? 'Profile built' : 'Profile updated');
        go(out.item.id);
      } else {
        toast('info', out.reason ?? 'Nothing new to fold in');
      }
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setRebuilding(false);
    }
  }

  /** Read the part of the open session no belief reflects yet, then show what it produced. */
  async function distillOpen() {
    if (!open) return;
    setDistilling(true);
    try {
      const out = await api.distillSession(open.id);
      setOpen(out.item);
      toast(
        'success',
        out.created > 0
          ? `${out.created} new ${out.created === 1 ? 'belief' : 'beliefs'}`
          : 'Nothing new to keep',
      );
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setDistilling(false);
    }
  }

  /** Replace who can read the open memory; the form keeps its input if the server refuses. */
  async function share(spec: SharingSpec) {
    if (!open) return;
    try {
      setOpen(await api.setSharing(open.id, spec));
      toast('success', spec.visibility === 'private' ? 'Now private' : 'Sharing updated');
      await reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  const totalAll = totals.L0 + totals.L1 + totals.L2;
  // The beliefs distilled from the open session, found by the same grouping the list uses.
  const openBeliefs = useMemo(() => {
    if (!open || !isSessionRecord(open)) return [];
    return (
      groupBeliefsBySession(items).groups.find((g) => g.evidence.id === open.id)?.beliefs ?? []
    );
  }, [open, items]);
  const pendingSessions = useMemo(() => countPending(groupBeliefsBySession(items).groups), [items]);

  return (
    <div className={inspector ? 'split with-side' : 'split'}>
      <section className="split-list">
        <div className="split-head">
          <PageHeader
            title="Conversations"
            subtitle="What your agents distilled from past sessions."
          />
          <p className="dim split-hint">
            {count(totals.L2)} {totals.L2 === 1 ? 'profile' : 'profiles'} · {count(totals.L1)}{' '}
            {totals.L1 === 1 ? 'belief' : 'beliefs'} · {count(totals.L0)} evidence. Beliefs are
            grouped by the session they came from.
          </p>
        </div>

        {!loaded ? (
          <div className="split-scroll">
            <Skeleton lines={5} />
          </div>
        ) : items.length === 0 ? (
          <div className="split-scroll">
            <p className="dim-faint split-none">No conversations captured yet.</p>
          </div>
        ) : (
          <div className="conv-stack">
            <div className="conv-region l2">
              <div className="conv-region-head">Profiles</div>
              <div className="conv-region-scroll">
                <ProfileSections
                  items={items.filter((i) => i.layer === 'L2')}
                  {...(id ? { activeId: id } : {})}
                  busy={rebuilding}
                  readOnly={previewing}
                  onOpen={go}
                  onWrite={() => setProfileDialog('new')}
                  onRebuild={() => void rebuild()}
                />
              </div>
            </div>
            <div className="conv-region sessions">
              <div className="conv-region-head">
                Sessions
                {pendingSessions > 0 ? (
                  <span className="count">{pendingSessions} with new activity</span>
                ) : null}
              </div>
              <div className="conv-region-scroll">
                <SessionGroups
                  items={items}
                  {...(id ? { activeId: id } : {})}
                  {...(project ? { activeProject: project } : {})}
                  onOpen={go}
                  onOpenProject={openProject}
                />
              </div>
            </div>
          </div>
        )}
      </section>

      <section className="split-detail">
        {project ? (
          <ProjectDetail
            key={project}
            workspace={project}
            info={projectInfo}
            readOnly={previewing}
            busy={projectBusy}
            onGenerate={() => void generateProject()}
            onEdit={() => setProjectDialog(true)}
          />
        ) : open ? (
          <article className="detail">
            <header className="detail-head">
              <div className="row">
                <Badge tone="episodic">{LAYER_COPY[open.layer].name}</Badge>
                {open.kind ? <Badge>{open.kind}</Badge> : null}
                {open.sharing.tier === 'private' ? null : (
                  <Badge>{TIER_LABEL[open.sharing.tier]}</Badge>
                )}
                <span className="dim">{timeAgo(open.updatedAt)}</span>
              </div>
              <div className="row">
                {open.kind === 'profile' && open.editable ? (
                  <Button
                    size="sm"
                    icon={Pencil}
                    disabled={previewing}
                    onClick={() => setProfileDialog('edit')}
                  >
                    Edit
                  </Button>
                ) : null}
                <Button
                  variant="danger"
                  size="sm"
                  icon={Trash2}
                  disabled={previewing}
                  onClick={() => void remove(open)}
                >
                  Delete
                </Button>
                <IconButton
                  icon={inspector ? PanelRightClose : PanelRightOpen}
                  label={inspector ? 'Hide details' : 'Show details'}
                  onClick={() => setInspector((v) => !v)}
                />
              </div>
            </header>
            {open.layer === 'L2' ? <h2 className="detail-title">{l2Title(open)}</h2> : null}
            {isSessionRecord(open) ? (
              <SessionDetail
                key={open.id}
                item={open}
                beliefs={openBeliefs}
                readOnly={previewing}
                busy={distilling}
                onOpen={go}
                onDistill={() => void distillOpen()}
              />
            ) : (
              <MemoryView item={open} />
            )}
            {open.editNote ? <p className="dim doc-note">{open.editNote}</p> : null}

            {sources.length > 0 ? (
              <section className="detail-sources">
                <h3>
                  Derived from <span className="count">{open.sourceIds.length}</span>
                </h3>
                <ul className="mem-list">
                  {sources.map((s) => (
                    <li key={s.id}>
                      <button type="button" className="mem-row compact" onClick={() => go(s.id)}>
                        <span className="mem-row-head">
                          <Badge>{s.layer}</Badge>
                          <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden />
                        </span>
                        <span className="mem-row-text">
                          {s.layer === 'L0'
                            ? evidenceSummary(parseEvidence(s.content))
                            : memoryHeading(s.content, s.content)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {open.sourceIds.length > MAX_SOURCES ? (
                  <p className="dim-faint">
                    Showing {MAX_SOURCES} of {open.sourceIds.length}.
                  </p>
                ) : null}
              </section>
            ) : null}
          </article>
        ) : (
          <EmptyState
            icon={MessagesSquare}
            title={totalAll === 0 ? 'Nothing captured yet' : 'Pick a memory'}
            hint={
              totalAll === 0
                ? 'Connect an agent through the hook or proxy and its conversations will show up here, distilled into beliefs and profiles.'
                : 'Choose one on the left to read it and follow it back to its evidence.'
            }
          />
        )}
      </section>

      {projectDialog ? (
        <ProfileDialog
          {...(projectInfo?.understanding ? { initial: projectInfo.understanding.content } : {})}
          copy={{
            title: 'Project description',
            hint: 'What this project is, how it is organised and the rules that apply. It is kept exactly as written and given only to sessions in this project.',
            placeholder:
              '## Purpose\n- Payment service for the storefront\n\n## Conventions\n- Money is stored as integer cents',
            label: 'Project description',
          }}
          busy={saving}
          onSave={(c) => void saveProject(c)}
          onCancel={() => setProjectDialog(false)}
        />
      ) : null}

      {profileDialog ? (
        <ProfileDialog
          {...(profileDialog === 'edit' && open ? { initial: open.content } : {})}
          busy={saving}
          onSave={(c) => void saveProfile(c)}
          onCancel={() => setProfileDialog(null)}
        />
      ) : null}

      {inspector ? (
        <aside className="notes-side" aria-label="Details">
          {open ? (
            <div className="inspector">
              <AccessPanel note={open} onShare={share} readOnly={previewing} />
            </div>
          ) : (
            <p className="dim-faint side-empty">Access and sharing appear here.</p>
          )}
        </aside>
      ) : null}
    </div>
  );
}
