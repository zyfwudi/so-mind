import { FilePlus2, FlaskConical, Library } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import type { MemoryItem, MemoryStats, PlaygroundStatus } from '../api/types';
import { Badge, Button, Card, EmptyState, PageHeader, Skeleton } from '../components/ui/primitives';
import { count, errMsg, timeAgo } from '../lib/format';
import { useViewer } from '../lib/useViewer';
import { Tip } from '../components/ui/tip';

interface Data {
  stats: MemoryStats;
  recent: MemoryItem[];
  status: PlaygroundStatus;
}

const LAYERS: Array<{ key: 'L0' | 'L1' | 'L2'; name: string; hint: string }> = [
  { key: 'L0', name: 'Evidence', hint: 'Raw text: conversations, notes and imports as written.' },
  { key: 'L1', name: 'Beliefs', hint: 'Facts merged across sessions, updated in place.' },
  { key: 'L2', name: 'Profiles', hint: 'Personas and project summaries built from beliefs.' },
];

export function Overview() {
  const viewerId = useViewer();
  const [data, setData] = useState<Data>();
  const [error, setError] = useState<string>();

  // biome-ignore lint/correctness/useExhaustiveDependencies: switching viewer must refetch
  useEffect(() => {
    let live = true;
    Promise.all([api.stats(), api.listMemories({ limit: 6 }), api.playgroundStatus()])
      .then(([stats, page, status]) => {
        if (live) setData({ stats, recent: page.items.filter((m) => !m.superseded), status });
      })
      .catch((e) => live && setError(errMsg(e)));
    return () => {
      live = false;
    };
  }, [viewerId]);

  if (error) {
    return (
      <div className="page">
        <PageHeader title="Overview" />
        <EmptyState
          title="Could not load the overview"
          hint={`The server answered: ${error}. If it is not running, start so-mind-playground and reload. If it uses a token, set it in Settings.`}
          action={
            <Link to="/settings">
              <Button>Open settings</Button>
            </Link>
          }
        />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="page">
        <PageHeader title="Overview" />
        <Skeleton lines={6} />
      </div>
    );
  }

  const { stats, recent, status } = data;
  const empty = stats.live === 0;

  return (
    <div className="page">
      <PageHeader
        title="Overview"
        subtitle="What your agents remember, and how well it can be found."
        actions={
          <Link to="/notes?new=1">
            <Button variant="primary" icon={FilePlus2}>
              Write a note
            </Button>
          </Link>
        }
      />

      {empty ? (
        <EmptyState
          icon={Library}
          title="Nothing remembered yet"
          hint="Write a note, import documents, or connect an agent. Memories appear here as soon as they are stored."
          action={
            <div className="row">
              <Link to="/notes?new=1">
                <Button variant="primary">Write a note</Button>
              </Link>
              <Link to="/knowledge?import=1">
                <Button>Import documents</Button>
              </Link>
            </div>
          }
        />
      ) : (
        <>
          <div className="tiles">
            <Tile
              label="Memories"
              value={count(stats.live)}
              note={`${count(stats.superseded)} older versions hidden`}
            />
            <Tile
              label="Knowledge"
              value={count(stats.byTrack.knowledge)}
              note="Notes and imported documents"
            />
            <Tile
              label="Conversations"
              value={count(stats.byTrack.episodic)}
              note="Captured from agent sessions"
            />
            <Tile
              label="Last change"
              value={timeAgo(stats.latestAt)}
              note={stats.latestAt ? new Date(stats.latestAt).toLocaleString() : undefined}
            />
          </div>

          <div className="overview-grid">
            <Card title="Distillation layers">
              <p className="dim card-lede">
                How far each memory sits from the original text. Distilled layers keep recall short;
                evidence stays one step away.
              </p>
              <LayerBar stats={stats} />
              <ul className="layer-list">
                {LAYERS.map((l) => (
                  <li key={l.key}>
                    <span className={`swatch ${l.key}`} />
                    <div>
                      <strong>
                        {l.name} <span className="dim-faint">{l.key}</span>
                      </strong>
                      <p className="dim">{l.hint}</p>
                    </div>
                    <span className="layer-count">{count(stats.byLayer[l.key])}</span>
                  </li>
                ))}
              </ul>
            </Card>

            <Card title="Retrieval">
              <Retrieval status={status} />
              <Link to="/playground" className="card-link">
                <FlaskConical size={14} strokeWidth={1.75} aria-hidden /> Try a query in the recall
                lab
              </Link>
            </Card>
          </div>

          <Card title="Recently updated" className="recent-card">
            <ul className="recent">
              {recent.map((m) => (
                <li key={m.id}>
                  <Link
                    to={
                      m.track === 'episodic'
                        ? `/conversations/${encodeURIComponent(m.id)}`
                        : `${m.kind === 'note' ? '/notes' : '/knowledge'}/${encodeURIComponent(m.id)}`
                    }
                  >
                    <span className="recent-title">{m.title}</span>
                    <Badge tone={m.track}>{m.track}</Badge>
                    <Badge>{m.layer}</Badge>
                    <span className="dim recent-time">{timeAgo(m.updatedAt)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}

function Tile(props: { label: string; value: string; note?: string }) {
  return (
    <div className="tile">
      <span className="tile-label">{props.label}</span>
      <span className="tile-value">{props.value}</span>
      {props.note ? <span className="tile-note">{props.note}</span> : null}
    </div>
  );
}

/** One stacked bar; segment widths are proportional, empty layers collapse out. */
function LayerBar({ stats }: { stats: MemoryStats }) {
  const total = stats.byLayer.L0 + stats.byLayer.L1 + stats.byLayer.L2;
  return (
    <div className="layer-bar" role="img" aria-label="Memories by distillation layer">
      {LAYERS.map((l) =>
        stats.byLayer[l.key] > 0 ? (
          <Tip key={l.key} tip={`${l.name}: ${stats.byLayer[l.key]}`}>
            <span
              className={`swatch ${l.key}`}
              style={{ width: `${(stats.byLayer[l.key] / total) * 100}%` }}
            />
          </Tip>
        ) : null,
      )}
    </div>
  );
}

function Retrieval({ status }: { status: PlaygroundStatus }) {
  const mode = !status.vectorEnabled ? 'keyword' : status.vectorDegraded ? 'degraded' : 'hybrid';
  const text = {
    keyword:
      'Keyword and graph search. No embedding model is configured, so meaning-based matches are off.',
    degraded: `Embedding backend ${status.embedder} is unreachable. Search runs on keywords and graph only, and retries automatically.`,
    hybrid: `Keyword, graph and vector search are all active, using ${status.embedder} (${status.dimensions} dimensions).`,
  }[mode];
  return (
    <div className="retrieval">
      <div className="row">
        <span className={`conn-dot ${mode}`} />
        <strong>
          {mode === 'hybrid'
            ? 'Hybrid search'
            : mode === 'degraded'
              ? 'Degraded'
              : 'Keyword search'}
        </strong>
      </div>
      <p className="dim">{text}</p>
    </div>
  );
}
