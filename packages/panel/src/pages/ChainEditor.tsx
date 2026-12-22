import { ArrowLeft, Eraser, Play, RotateCcw, Save, Wand2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/client';
import type { InjectionMode, InjectionSettings } from '../api/types';
import { ChainCanvas } from '../components/chain/ChainCanvas';
import { ChainInspector, type NodePatch } from '../components/chain/ChainInspector';
import { ChainPalette } from '../components/chain/ChainPalette';
import type { PaletteDrop } from '../components/chain/kinds';
import { ReadResultView } from '../components/chain/ReadResult';
import { useFeedback } from '../components/ui/feedback';
import { Button, EmptyState } from '../components/ui/primitives';
import { nextSlot } from '../lib/chain/geometry';
import {
  type ChainGraph,
  type ChainNode,
  DEFAULT_BUDGET,
  DEFAULT_K,
  KIND_META,
  chainIssues,
  defaultChain,
  dropInvalidEdges,
  modeOfNode,
  newId,
  newNode,
  templateChain,
} from '../lib/chain/graph';
import { refLabel } from '../lib/chain/plan';
import {
  type NodeRun,
  type ReadResult,
  planRead,
  readIssue,
  runRead,
  sourceLabel,
} from '../lib/chain/read';
import { loadChain, saveChain } from '../lib/chain/store';
import type { ChainGraph as Chain } from '../lib/chain/graph';
import { useChainData } from '../lib/chain/useChainData';
import { errMsg } from '../lib/format';
import { useViewer } from '../lib/useViewer';
import { TextInput } from '../components/ui/fields';

/** Opens the chain named in the address; a chain that is not there sends you back to the list. */
export function ChainEditor() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { toast } = useFeedback();
  const [initial] = useState<Chain | undefined>(() => loadChain(id));
  useEffect(() => {
    if (!initial) {
      toast('info', 'That chain is not saved in this browser.');
      navigate('/chains', { replace: true });
    }
  }, [initial, navigate, toast]);
  return initial ? <Editor key={initial.id} initial={initial} /> : null;
}

function Editor({ initial }: { initial: Chain }) {
  const navigate = useNavigate();
  const { toast, confirm } = useFeedback();
  const previewing = useViewer() !== '';
  const [graph, setGraph] = useState<ChainGraph>(initial);
  const [dirty, setDirty] = useState(false);
  const [selNode, setSelNode] = useState<string>();
  const [selEdge, setSelEdge] = useState<string>();
  const [runs, setRuns] = useState<ReadonlyMap<string, NodeRun>>(new Map());
  const [results, setResults] = useState<ReadonlyMap<string, ReadResult>>(new Map());
  const [running, setRunning] = useState(false);
  // What the agent follows now. A node's own mode is a trial until it is applied.
  const [saved, setSaved] = useState<InjectionSettings>();
  const [applying, setApplying] = useState(false);

  const onError = useCallback((m: string) => toast('error', m), [toast]);
  const { workspaces, documents, loading } = useChainData(onError);

  useEffect(() => {
    api.injectionSettings().then(
      (v) => setSaved(v.settings),
      () => setSaved(undefined),
    );
  }, []);

  const edit = useCallback((fn: (g: ChainGraph) => ChainGraph) => {
    setGraph(fn);
    setDirty(true);
    setRuns(new Map());
    setResults(new Map());
  }, []);

  const issues = useMemo(() => {
    const base = chainIssues(graph);
    const graphIssue = base.graph ?? readIssue(graph);
    return { nodes: base.nodes, ...(graphIssue ? { graph: graphIssue } : {}) };
  }, [graph]);
  const steps = useMemo(() => planRead(graph), [graph]);
  const used = useMemo(
    () => new Set(graph.nodes.filter((n) => n.ref !== undefined).map((n) => `${n.kind}:${n.ref}`)),
    [graph.nodes],
  );

  const describe = useCallback(
    (n: ChainNode) => {
      if (n.kind === 'persona') {
        return {
          title: 'You',
          sub: modeOfNode(n) === 'inject' ? 'Handed over whole' : 'Found by the query',
        };
      }
      if (n.kind === 'project') {
        const how = modeOfNode(n) === 'inject' ? 'Handed over whole' : 'Found by the query';
        return { title: n.ref ? refLabel(n) : 'Not chosen', sub: n.ref ? how : 'Pick a project' };
      }
      if (n.kind === 'project-docs') {
        return {
          title: n.ref ? refLabel(n) : 'Not chosen',
          sub: n.ref ? 'CLAUDE.md, AGENTS.md' : 'Pick a project',
        };
      }
      if (n.kind === 'lessons') return { title: 'Lessons', sub: 'Found by the query' };
      if (n.kind === 'workspace') {
        const w = workspaces.find((x) => x.key === n.ref);
        const layers = n.layers && n.layers.length > 0 ? ` · ${n.layers.join('/')}` : '';
        return {
          title: refLabel(n),
          sub: w ? `${w.sessions} sessions${layers}` : 'Pick a project',
        };
      }
      if (n.kind === 'document') {
        if (n.ref === undefined) return { title: 'Not chosen', sub: 'Pick a document' };
        const d = documents.find((x) => x.docId === n.ref);
        const part =
          n.sections && n.sections.length > 0
            ? `${n.sections.length} section(s)`
            : 'whole document';
        return { title: d?.name ?? n.name ?? n.ref, sub: part };
      }
      if (n.kind === 'recall') {
        const q = (n.query ?? '').trim();
        return { title: q || 'No query yet', sub: `best ${n.k ?? DEFAULT_K}` };
      }
      return { title: 'Into the agent', sub: `${n.budget ?? DEFAULT_BUDGET} tokens` };
    },
    [workspaces, documents],
  );

  const add = (drop: PaletteDrop, x?: number, y?: number) => {
    const at = x !== undefined && y !== undefined ? { x, y } : nextSlot(graph.nodes);
    const node: ChainNode = {
      ...newNode(drop.kind, at.x, at.y, drop.ref),
      ...(drop.name ? { name: drop.name } : {}),
    };
    edit((g) => ({ ...g, nodes: [...g.nodes, node] }));
    setSelNode(node.id);
    setSelEdge(undefined);
  };

  const removeNode = (id: string) => {
    edit((g) => ({
      ...g,
      nodes: g.nodes.filter((n) => n.id !== id),
      edges: g.edges.filter((e) => e.from !== id && e.to !== id),
    }));
    setSelNode(undefined);
  };

  const applyTemplate = async () => {
    if (graph.nodes.length > 0) {
      const ok = await confirm({
        title: 'Replace the canvas?',
        body: 'The template starts a new chain. What is on the canvas now will be lost unless it was saved.',
        confirmLabel: 'Replace',
      });
      if (!ok) return;
    }
    // Keep this chain's identity and name; only its nodes and links start over.
    edit((g) => ({
      ...g,
      nodes: templateChain(workspaces[0]?.key).nodes,
      edges: templateChain(workspaces[0]?.key).edges,
    }));
    setSelNode(undefined);
    setSelEdge(undefined);
  };

  /** Back to the chain every new one starts from: persona handed over, project memory and lessons searched. */
  const resetToDefault = async () => {
    const ok = await confirm({
      title: 'Reset to the default?',
      body: 'This chain goes back to your persona handed over whole, with the project’s memory and your lessons searched by the query. What is on the canvas now is replaced.',
      confirmLabel: 'Reset',
      danger: true,
    });
    if (!ok) return;
    const d = defaultChain(workspaces[0]?.key);
    edit((g) => ({ ...g, nodes: d.nodes, edges: d.edges }));
    setSelNode(undefined);
    setSelEdge(undefined);
  };

  const clear = async () => {
    if (graph.nodes.length === 0) return;
    const ok = await confirm({
      title: 'Clear the canvas?',
      body: 'This removes every node and link. A saved copy stays until you save again.',
      confirmLabel: 'Clear',
      danger: true,
    });
    if (!ok) return;
    edit((g) => ({ ...g, nodes: [], edges: [] }));
    setSelNode(undefined);
    setSelEdge(undefined);
  };

  const save = () => {
    const done = saveChain(graph);
    if (done) {
      setGraph(done);
      setDirty(false);
      toast('success', 'Chain saved in this browser');
    } else toast('error', 'Could not save: browser storage is unavailable or full');
  };

  /**
   * Save one half of the injection setting. Unlike everything else on this page it changes what
   * agents get, so it asks first and says what will happen.
   */
  const applyMode = async (kind: 'persona' | 'project', mode: InjectionMode) => {
    const what =
      kind === 'persona' ? 'your persona and pinned profiles' : 'the project description';
    const ok = await confirm({
      title: 'Change what every agent gets?',
      body:
        mode === 'inject'
          ? `${what[0].toUpperCase()}${what.slice(1)} will be put in the context on every turn.`
          : `${what[0].toUpperCase()}${what.slice(1)} will only be there when the query finds it.`,
      confirmLabel: 'Apply',
    });
    if (!ok) return;
    setApplying(true);
    try {
      const next = {
        ...(saved ?? { persona: 'inject', project: 'inject' }),
        [kind]: mode,
      } as InjectionSettings;
      setSaved((await api.saveInjectionSettings(next)).settings);
      toast('success', 'Saved. Agents follow it from the next turn.');
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setApplying(false);
    }
  };

  /** Recall only reads, so there is nothing to confirm: it runs and shows what came back. */
  const tryRecall = async () => {
    if (issues.graph) return toast('info', issues.graph);
    if (issues.nodes.size > 0) {
      const first = graph.nodes.find((n) => issues.nodes.has(n.id));
      if (first) setSelNode(first.id);
      return toast(
        'info',
        `${KIND_META[first?.kind ?? 'recall'].label}: ${[...issues.nodes.values()][0]}`,
      );
    }
    setRunning(true);
    setRuns(new Map());
    setResults(new Map());
    try {
      const out = await runRead(
        graph,
        {
          recall: (req) => api.recall(req),
          injection: (workspace, trial) => api.injectionPreview(workspace, trial),
        },
        (id, v) => {
          setRuns((m) => new Map(m).set(id, v));
          if (v.result) setResults((m) => new Map(m).set(id, v.result as ReadResult));
        },
      );
      if ([...out.values()].some((r) => r.state === 'error')) toast('error', 'The read failed');
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setRunning(false);
    }
  };

  const node = graph.nodes.find((n) => n.id === selNode);
  const edge = graph.edges.find((e) => e.id === selEdge);
  const label = (id: string) => {
    const n = graph.nodes.find((x) => x.id === id);
    if (!n) return id;
    return KIND_META[n.kind].category === 'source' ? sourceLabel(n) : KIND_META[n.kind].label;
  };
  const locked = previewing || running;
  const shown = steps
    .map((s) => results.get(s.outId))
    .find((r): r is ReadResult => r !== undefined);

  const onChangeNode = (id: string, patch: NodePatch) => {
    const changed = applyGraph(graph, id, patch);
    // Changing how a persona or a project description reaches the agent changes where it may
    // link to: its old links go, and the person is told rather than left to find out.
    if (changed.dropped.length > 0) {
      toast(
        'info',
        `${changed.dropped.length === 1 ? 'A link was' : `${changed.dropped.length} links were`} removed: ${KIND_META[graph.nodes.find((n) => n.id === id)?.kind ?? 'persona'].label} now reaches the agent differently.`,
      );
    }
    edit(() => changed.graph);
  };

  return (
    <div className="chain-page">
      <header className="chain-toolbar">
        <Button
          variant="ghost"
          size="sm"
          icon={ArrowLeft}
          aria-label="Back to all chains"
          onClick={() => navigate('/chains')}
        >
          All chains
        </Button>
        <TextInput
          className="chain-name"
          aria-label="Chain name"
          value={graph.name}
          maxLength={80}
          disabled={locked}
          onChange={(e) => edit((g) => ({ ...g, name: e.target.value }))}
        />
        {dirty ? <span className="chain-dirty">Unsaved</span> : null}
        <span className="chain-spacer" />
        <Button
          size="sm"
          icon={RotateCcw}
          disabled={locked || loading}
          onClick={() => void resetToDefault()}
        >
          Reset to default
        </Button>
        <Button
          size="sm"
          icon={Wand2}
          disabled={locked || loading}
          onClick={() => void applyTemplate()}
        >
          Full example
        </Button>
        <Button
          size="sm"
          icon={Eraser}
          disabled={locked || graph.nodes.length === 0}
          onClick={() => void clear()}
        >
          Clear
        </Button>
        <Button size="sm" icon={Save} disabled={locked || !dirty} onClick={save}>
          Save
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon={Play}
          disabled={previewing || running || loading}
          onClick={() => void tryRecall()}
        >
          {running ? 'Reading…' : 'Try recall'}
        </Button>
      </header>
      <div className={shown ? 'chain-body with-result' : 'chain-body'}>
        <ChainPalette
          workspaces={workspaces}
          documents={documents}
          loading={loading}
          used={used}
          disabled={locked}
          onAdd={(d) => add(d)}
        />
        <div className="chain-center">
          <ChainCanvas
            graph={graph}
            {...(selNode ? { selectedNode: selNode } : {})}
            {...(selEdge ? { selectedEdge: selEdge } : {})}
            runs={runs}
            issues={issues.nodes}
            describe={describe}
            readOnly={locked}
            empty={
              <EmptyState
                title="Assemble what an agent reads"
                hint="Drag projects and documents in, link them to Recall, then Inject. Try recall shows what an agent would get, and from where."
                action={
                  <Button
                    variant="primary"
                    icon={Wand2}
                    disabled={locked || loading}
                    onClick={() => void applyTemplate()}
                  >
                    Start from template
                  </Button>
                }
              />
            }
            onSelectNode={(id) => {
              setSelNode(id);
              if (id) setSelEdge(undefined);
            }}
            onSelectEdge={(id) => {
              setSelEdge(id);
              if (id) setSelNode(undefined);
            }}
            onMoveNode={(id, x, y) => {
              setGraph((g) => ({
                ...g,
                nodes: g.nodes.map((n) => (n.id === id ? { ...n, x, y } : n)),
              }));
              setDirty(true);
            }}
            onConnect={(from, to) => {
              const id = newId('e');
              edit((g) => ({ ...g, edges: [...g.edges, { id, from, to }] }));
              setSelEdge(id);
              setSelNode(undefined);
            }}
            onReject={(reason) => toast('info', reason)}
            onDropNew={(d, x, y) => add(d, x, y)}
          />
          {shown ? <ReadResultView result={shown} onSelect={(id) => setSelNode(id)} /> : null}
        </div>
        <ChainInspector
          {...(node ? { node } : {})}
          {...(edge ? { edge, edgeLabel: `${label(edge.from)} → ${label(edge.to)}` } : {})}
          workspaces={workspaces}
          documents={documents}
          saved={saved}
          applying={applying}
          onApplyMode={(k, m) => void applyMode(k, m)}
          summary={<Summary recalls={steps.length} issue={issues.graph} />}
          {...(node && issues.nodes.get(node.id) ? { issue: issues.nodes.get(node.id) } : {})}
          {...(node && runs.get(node.id) ? { run: runs.get(node.id) } : {})}
          readOnly={locked}
          onChangeNode={onChangeNode}
          onRemoveNode={removeNode}
          onRemoveEdge={(id) => {
            edit((g) => ({ ...g, edges: g.edges.filter((e) => e.id !== id) }));
            setSelEdge(undefined);
          }}
        />
      </div>
    </div>
  );
}

/** The graph after patching one node, without the links the patched node no longer allows. */
function applyGraph(g: ChainGraph, id: string, patch: NodePatch) {
  return dropInvalidEdges({
    ...g,
    nodes: g.nodes.map((n) => (n.id === id ? applyPatch(n, patch) : n)),
  });
}

/** Apply a patch, dropping a key whose new value is `undefined` rather than storing it. */
function applyPatch(n: ChainNode, patch: NodePatch): ChainNode {
  const next: Record<string, unknown> = { ...n };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next as unknown as ChainNode;
}

function Summary(props: { recalls: number; issue?: string | undefined }) {
  return (
    <>
      <p className="dim">
        {props.recalls === 0
          ? 'Add a Recall node and link a project or a document into it.'
          : `${props.recalls} recall${props.recalls === 1 ? '' : 's'} on this canvas. Try recall runs each one and shows what came back below the canvas.`}
      </p>
      <p className="dim">
        Recall only reads: it changes nothing and does not count as a use of the memory. Only
        sources you can already read are searched, so this never shows more than an agent of yours
        would see.
      </p>
      {props.issue ? <p className="chain-issue">{props.issue}</p> : null}
    </>
  );
}
