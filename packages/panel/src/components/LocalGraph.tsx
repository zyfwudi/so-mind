import { Maximize2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import type { NoteGraph } from '../api/types';
import { expandGraph } from '../lib/graph/expand';
import { KIND, sceneFrom, visibility } from '../lib/graph/scene';
import { useGraphCanvas } from '../lib/graph/useGraphCanvas';
import { useTheme } from '../lib/theme';
import { Segmented } from './ui/primitives';

type Local = NoteGraph & { centre: string; depth: number; truncated: boolean };

const EVERYTHING = {
  kinds: new Set<number>([KIND.note, KIND.doc, KIND.missing]),
  orphans: true,
  hiddenGroups: new Set<number>(),
};
const NO_MATCHES: ReadonlySet<number> = new Set();

/**
 * The graph around the open note or document: what it links to and what links to it, one
 * or two links out. It reuses the full graph's canvas and layout, small. A click goes to
 * that item; the item you are on is ringed so you can find yourself.
 */
export function LocalGraph(props: {
  /** Memory id of the open item (any chunk of a document works). */
  id: string;
  /** Changes when the item is saved, so the picture follows what was just written. */
  version?: number | string;
  onOpen: (id: string) => void;
}) {
  const { id, version, onOpen } = props;
  const [theme] = useTheme();
  const [depth, setDepth] = useState<1 | 2>(1);
  const [data, setData] = useState<Local>();
  const [failed, setFailed] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` refetches after a save
  useEffect(() => {
    let live = true;
    setFailed(false);
    api
      .localGraph(id, depth)
      .then((g) => live && setData(g))
      .catch(() => live && (setData(undefined), setFailed(true)));
    return () => {
      live = false;
    };
  }, [id, depth, version]);

  const scene = useMemo(
    () => sceneFrom(expandGraph(data ?? { nodes: [], edges: [] }, new Map())),
    [data],
  );
  const visible = useMemo(() => visibility(scene, EVERYTHING), [scene]);
  const centre = data ? scene.indexOf.get(data.centre) : undefined;
  const marked = useMemo<ReadonlySet<number>>(
    () => (centre === undefined ? NO_MATCHES : new Set([centre])),
    [centre],
  );
  const sceneRef = useRef(scene);
  sceneRef.current = scene;

  const open = useCallback(
    (i: number) => {
      const s = sceneRef.current;
      if (s.kind[i] === KIND.missing) return;
      onOpen((s.memoryIds[i] ?? s.ids[i]) as string);
    },
    [onOpen],
  );

  const { host, canvas } = useGraphCanvas({
    scene,
    dark: theme === 'dark',
    visible,
    matches: NO_MATCHES,
    marked,
    focusGroup: -1,
    colourByFolder: false,
    onHover: () => {},
    onClick: (i) => open(i),
  });

  const alone = data !== undefined && data.nodes.length <= 1;

  return (
    <div className="local-graph">
      <div className="local-graph-bar">
        <Segmented<'1' | '2'>
          label="Links out"
          value={String(depth) as '1' | '2'}
          onChange={(v) => setDepth(v === '2' ? 2 : 1)}
          options={[
            { value: '1', label: '1 link' },
            { value: '2', label: '2 links' },
          ]}
        />
        <Link className="local-graph-full" to="/graph" title="Open the full graph">
          <Maximize2 size={12} aria-hidden /> Full graph
        </Link>
      </div>
      <div className="local-graph-canvas" ref={host}>
        <canvas
          ref={canvas}
          role="img"
          aria-label="Graph of what this links to and what links here"
        />
        {failed ? <p className="local-graph-note dim-faint">Could not load the graph.</p> : null}
        {alone ? (
          <p className="local-graph-note dim-faint">
            No links yet. Write [[Title]] in a note, or link here from another.
          </p>
        ) : null}
        {data?.truncated ? (
          <p className="local-graph-more dim-faint">
            Showing the best connected {data.nodes.length}
          </p>
        ) : null}
      </div>
    </div>
  );
}
