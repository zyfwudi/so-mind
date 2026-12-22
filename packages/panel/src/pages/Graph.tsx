import { Network, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import type { BlockHit, DocBlocks, NoteGraph } from '../api/types';
import { useFeedback } from '../components/ui/feedback';
import { Button, Chip, EmptyState, PageHeader, Skeleton } from '../components/ui/primitives';
import { expandGraph } from '../lib/graph/expand';
import { type Scene, KIND, groupShade, sceneFrom, search, visibility } from '../lib/graph/scene';
import { useGraphCanvas } from '../lib/graph/useGraphCanvas';
import { errMsg } from '../lib/format';
import { useTheme } from '../lib/theme';
import { useViewer } from '../lib/useViewer';
import { TextInput } from '../components/ui/fields';
import { Tip } from '../components/ui/tip';

/**
 * Notes and documents as a graph of their links, like Obsidian's graph view. A document
 * is one node until you open it; opened, it becomes its blocks, tied by heading structure
 * and reading order, with links attached to the exact block they were written in or point
 * at. The layout runs in a Web Worker and the canvas redraws only when something changed,
 * so the page stays responsive however large the graph gets.
 */
export function Graph() {
  const { toast } = useFeedback();
  const viewer = useViewer();
  const [data, setData] = useState<NoteGraph>();

  // biome-ignore lint/correctness/useExhaustiveDependencies: switching viewer must refetch
  useEffect(() => {
    let live = true;
    setData(undefined);
    api
      .noteGraph()
      .then((g) => live && setData(g))
      .catch((e) => live && toast('error', errMsg(e)));
    return () => {
      live = false;
    };
  }, [toast, viewer]);

  return (
    <div className="page graph-page">
      <PageHeader
        title="Graph"
        subtitle="Notes and documents connected by the links people wrote. Nothing here is inferred."
      />
      {!data ? (
        <Skeleton lines={4} />
      ) : data.nodes.length === 0 ? (
        <EmptyState
          icon={Network}
          title="Nothing to connect yet"
          hint="Write a note and link another with [[Title]]. Typing [[ suggests the titles you already have."
        />
      ) : (
        <GraphView data={data} />
      )}
    </div>
  );
}

const KIND_LABEL = ['Notes', 'Documents', 'Missing'] as const;
/** Opening many documents at once defeats the point of collapsing them. */
const MAX_OPEN = 8;

function GraphView({ data }: { data: NoteGraph }) {
  const { toast } = useFeedback();
  const navigate = useNavigate();
  const [theme] = useTheme();

  const [open, setOpen] = useState<ReadonlyMap<string, DocBlocks>>(new Map());
  const [kinds, setKinds] = useState<Set<number>>(new Set([KIND.note, KIND.doc, KIND.missing]));
  const [orphans, setOrphans] = useState(true);
  const [hiddenGroups, setHiddenGroups] = useState<Set<number>>(new Set());
  const [colourByFolder, setColourByFolder] = useState(true);
  const [query, setQuery] = useState('');
  const [focusGroup, setFocusGroup] = useState(-1);
  const [hover, setHover] = useState(-1);
  const [blockHits, setBlockHits] = useState<BlockHit[]>([]);

  const scene = useMemo(() => sceneFrom(expandGraph(data, open)), [data, open]);
  const visible = useMemo(
    () => visibility(scene, { kinds, orphans, hiddenGroups }),
    [scene, kinds, orphans, hiddenGroups],
  );
  const matches = useMemo(() => new Set(search(scene, query, visible)), [scene, query, visible]);
  const dark = theme === 'dark';

  // What a click does depends on what was clicked; read the latest scene without rebuilding.
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const openRef = useRef(open);
  openRef.current = open;

  const toggleOpen = useCallback(
    async (id: string) => {
      if (openRef.current.has(id)) {
        setOpen((cur) => {
          const next = new Map(cur);
          next.delete(id);
          return next;
        });
        return;
      }
      if (openRef.current.size >= MAX_OPEN) {
        toast('info', `Close one of the ${MAX_OPEN} open documents first.`);
        return;
      }
      try {
        const blocks = await api.docBlocks(id);
        setOpen((cur) => new Map(cur).set(id, blocks));
      } catch (e) {
        toast('error', errMsg(e));
      }
    },
    [toast],
  );

  const go = useCallback(
    (i: number) => {
      const s = sceneRef.current;
      const kind = s.kind[i] as number;
      if (kind === KIND.missing) {
        toast(
          'info',
          `No note titled “${s.titles[i]}” yet. Create one with that title to fill this in.`,
        );
        return;
      }
      const target = (s.memoryIds[i] ?? s.ids[i]) as string;
      navigate(`/${kind === KIND.note ? 'notes' : 'knowledge'}/${encodeURIComponent(target)}`);
    },
    [navigate, toast],
  );

  const { host, canvas, stats, fly } = useGraphCanvas({
    scene,
    dark,
    visible,
    matches,
    focusGroup,
    colourByFolder,
    onHover: setHover,
    // A collapsed document opens on click and goes to its page with Shift; a block goes
    // to its page, or with Shift closes its document. Everything else goes to its page.
    onClick: (i, alt) => {
      const s = sceneRef.current;
      if (s.kind[i] === KIND.doc && s.expandable[i] && !alt) void toggleOpen(s.ids[i] as string);
      else if (s.kind[i] === KIND.block && alt) void toggleOpen(s.doc[i] as string);
      else go(i);
    },
  });

  // Sections inside collapsed documents are found by the server: the graph holds no chunks
  // for them until the document is opened.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setBlockHits([]);
      return;
    }
    let live = true;
    const t = window.setTimeout(() => {
      api
        .searchBlocks(q)
        .then((r) => live && setBlockHits(r.hits.filter((h) => !openRef.current.has(h.root))))
        .catch(() => live && setBlockHits([]));
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [query]);

  // After a section is picked from the list, its document opens and the view goes to it.
  const pending = useRef<{ doc: string; index: number } | undefined>(undefined);
  const settle = useCallback(() => {
    const p = pending.current;
    if (!p) return;
    const i = sceneRef.current.indexOf.get(`${p.doc}#${p.index}`);
    if (i === undefined) return;
    pending.current = undefined;
    window.setTimeout(() => fly(i), 300);
  }, [fly]);
  const pick = useCallback(
    async (h: BlockHit) => {
      pending.current = { doc: h.root, index: h.index };
      if (!openRef.current.has(h.root)) await toggleOpen(h.root);
      else window.setTimeout(settle, 0);
      setQuery(h.title);
    },
    [toggleOpen, settle],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: run when the scene changes
  useEffect(() => {
    settle();
  }, [scene]);

  const counts = useMemo(() => {
    const c = [0, 0, 0];
    for (let i = 0; i < scene.n; i++) {
      const k = scene.kind[i] as number;
      if (k < 3) c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  }, [scene]);
  const toggleKind = (k: number) =>
    setKinds((cur) => {
      const next = new Set(cur);
      next.has(k) ? next.delete(k) : next.add(k);
      return next;
    });
  const toggleGroup = (g: number) =>
    setHiddenGroups((cur) => {
      const next = new Set(cur);
      next.has(g) ? next.delete(g) : next.add(g);
      return next;
    });

  const first = matches.size > 0 ? [...matches][0] : undefined;
  const legend = scene.groupNames.slice(0, 12);
  const card = hover >= 0 ? hoverCard(scene, hover) : undefined;

  return (
    <>
      <div className="graph-bar">
        <div className="graph-search">
          <Search size={14} strokeWidth={1.75} aria-hidden />
          <TextInput
            aria-label="Find in graph"
            placeholder="Find a note, document or section"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && first !== undefined) fly(first);
              if (e.key === 'Escape') setQuery('');
            }}
          />
          {query ? (
            <>
              <span className="graph-found">{matches.size}</span>
              <button type="button" aria-label="Clear search" onClick={() => setQuery('')}>
                <X size={13} aria-hidden />
              </button>
            </>
          ) : null}
        </div>
        {KIND_LABEL.map((label, k) => (
          <Chip key={label} active={kinds.has(k)} onClick={() => toggleKind(k)}>
            {label} <span className="n">{counts[k]}</span>
          </Chip>
        ))}
        <Chip active={orphans} onClick={() => setOrphans((o) => !o)}>
          Unlinked
        </Chip>
        <Chip active={colourByFolder} onClick={() => setColourByFolder((c) => !c)}>
          Shade by folder
        </Chip>
        {open.size > 0 ? (
          <Button size="sm" onClick={() => setOpen(new Map())}>
            Close {open.size} open
          </Button>
        ) : null}
      </div>

      {blockHits.length > 0 ? (
        <ul className="graph-hits" aria-label="Sections in collapsed documents">
          {blockHits.slice(0, 8).map((h) => (
            <li key={`${h.root}:${h.index}`}>
              <button type="button" onClick={() => void pick(h)}>
                <span className="graph-hit-title">{h.title}</span>
                <span className="graph-hit-doc dim-faint">{h.docTitle}</span>
              </button>
            </li>
          ))}
          {blockHits.length > 8 ? (
            <li className="more dim-faint">+{blockHits.length - 8} more sections</li>
          ) : null}
        </ul>
      ) : null}

      <div className="graph-stage">
        <div className="graph-canvas" ref={host}>
          <canvas ref={canvas} role="img" aria-label="Graph of linked notes and documents" />
          <div className="graph-meta dim-faint">
            {stats.nodes.toLocaleString()} nodes · {stats.edges.toLocaleString()} links shown
            {stats.settled ? '' : ' · laying out…'}
          </div>
          {card ? (
            <div className="graph-card" role="status">
              <strong>{card.title}</strong>
              {card.sub ? <span className="dim">{card.sub}</span> : null}
              {card.hint ? <span className="dim-faint">{card.hint}</span> : null}
            </div>
          ) : null}
        </div>
        {colourByFolder && legend.length > 1 ? (
          <ul className="graph-legend" aria-label="Folders">
            {legend.map((name, g) => (
              <li key={name || '(unfiled)'}>
                <Tip tip={hiddenGroups.has(g) ? 'Show this folder' : 'Hide this folder'}>
                  <button
                    type="button"
                    className={hiddenGroups.has(g) ? 'off' : ''}
                    onMouseEnter={() => setFocusGroup(g)}
                    onMouseLeave={() => setFocusGroup(-1)}
                    onFocus={() => setFocusGroup(g)}
                    onBlur={() => setFocusGroup(-1)}
                    onClick={() => toggleGroup(g)}
                  >
                    <span
                      className="swatch"
                      style={{ background: groupShade(g, scene.groupNames.length, dark) }}
                    />
                    <span className="name">{name || 'Unfiled'}</span>
                    <span className="n">{scene.groupSize[g]}</span>
                  </button>
                </Tip>
              </li>
            ))}
            {scene.groupNames.length > legend.length ? (
              <li className="more dim-faint">+{scene.groupNames.length - legend.length} more</li>
            ) : null}
          </ul>
        ) : null}
      </div>
      <p className="graph-hint dim-faint">
        Click a ringed document to open its sections · Shift-click to read it · drag to move ·
        scroll to zoom
      </p>
    </>
  );
}

/** What the hover card says about a node. */
function hoverCard(
  s: Scene,
  i: number,
): { title: string; sub?: string; hint?: string } | undefined {
  const title = s.titles[i];
  if (title === undefined) return undefined;
  const kind = s.kind[i] as number;
  if (kind === KIND.block) {
    return {
      title,
      sub: `Section ${(s.blockIndex[i] as number) + 1} of ${s.docTitles[i] ?? 'document'}`,
      hint: 'Click to read it · Shift-click to close the document',
    };
  }
  if (kind === KIND.doc) {
    const n = s.blocks[i] as number;
    return {
      title,
      sub: n > 1 ? `Document · ${n} sections` : 'Document',
      hint: s.expandable[i]
        ? 'Click to open its sections · Shift-click to read it'
        : 'Click to read it',
    };
  }
  if (kind === KIND.missing) return { title, sub: 'Linked, but no note has this title yet' };
  return { title, sub: s.draft[i] ? 'Draft note' : 'Note', hint: 'Click to open' };
}
