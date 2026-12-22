import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, authToken } from '../api/client';
import type {
  MemoryTrack,
  PlaygroundArm,
  PlaygroundDocument,
  PlaygroundFusion,
  PlaygroundHit,
  PlaygroundRecallResult,
  PlaygroundStatus,
} from '../api/types';
import { Page } from '../components/Page';
import { SelectField } from '../components/ui/select';
import { useViewer } from '../lib/useViewer';
import { CheckField, FileDrop, NumberInput, TextArea, TextInput } from '../components/ui/fields';
import { Button } from '../components/ui/primitives';
import { Tip } from '../components/ui/tip';

const ARMS: { id: PlaygroundArm; label: string; hint: string }[] = [
  { id: 'fts', label: 'fts', hint: 'BM25 keyword' },
  { id: 'vector', label: 'vector', hint: 'semantic (needs an embedder)' },
  { id: 'graph_fts', label: 'graph_fts', hint: 'entity match' },
  { id: 'graph_expand', label: 'graph_expand', hint: 'expands the other arms via the graph' },
];
/** Arms that produce candidates on their own; graph_expand only widens them. */
const SEED_ARMS: PlaygroundArm[] = ['fts', 'vector', 'graph_fts'];
const MAX_FILE_BYTES = 4 * 1024 * 1024;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function RecallPlayground() {
  const [status, setStatus] = useState<PlaygroundStatus>();
  const [docs, setDocs] = useState<PlaygroundDocument[]>([]);
  const [loadError, setLoadError] = useState<string>();

  const refresh = useCallback(async () => {
    try {
      const [s, d] = await Promise.all([api.playgroundStatus(), api.playgroundDocuments()]);
      setStatus(s);
      setDocs(d);
      setLoadError(undefined);
    } catch (e) {
      setLoadError(errMsg(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <Page
      title="Recall Playground"
      moat
      subtitle="Upload text into a local SQLite store, then tune the hybrid retrieval (arms, weights, fusion) and see why each chunk was recalled."
    >
      <StatusBar status={status} error={loadError} onToken={refresh} />
      <div className="pg-grid">
        <aside className="pg-side">
          <UploadCard onChanged={refresh} />
          <DocList docs={docs} onChanged={refresh} />
        </aside>
        <div className="pg-main">
          <RecallCard status={status} hasDocs={docs.length > 0} onRecalled={refresh} />
        </div>
      </div>
    </Page>
  );
}

function StatusBar(props: { status?: PlaygroundStatus; error?: string; onToken: () => void }) {
  const { status, error } = props;
  const [token, setToken] = useState(authToken.get());
  if (error) {
    return (
      <div className="pg-banner pg-banner-err" role="alert">
        <strong>Cannot reach the playground server.</strong> {error}
        <div className="pg-sub">
          Start it with{' '}
          <code>
            pnpm --filter @so-mind/agent build &amp;&amp; node
            packages/agent/dist/playground-cli.js --store-dir /tmp/so-mind-pg
          </code>{' '}
          (listens on 127.0.0.1:8787). If it was started with a token, enter it:
        </div>
        <form
          className="pg-row"
          onSubmit={(e) => {
            e.preventDefault();
            authToken.set(token.trim());
            props.onToken();
          }}
        >
          <TextInput
            type="password"
            aria-label="API token"
            placeholder="SO_MIND_PLAYGROUND_TOKEN"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <Button type="submit" size="sm">
            Use token
          </Button>
        </form>
      </div>
    );
  }
  if (!status) return <div className="pg-banner">Connecting…</div>;
  return (
    <div className="pg-banner">
      <span
        className={
          status.vectorEnabled ? (status.vectorDegraded ? 'pg-dot warn' : 'pg-dot on') : 'pg-dot'
        }
      />
      {!status.vectorEnabled
        ? 'Vectorless: keyword + graph only (started with SO_MIND_EMBEDDER=none, or no OpenAI key).'
        : status.vectorDegraded
          ? `Degraded: ${status.embedder} embedding backend unreachable — keyword + graph only, retrying automatically.`
          : `Hybrid: vector (${status.embedder}, ${status.dimensions}d) + keyword + graph`}
      <span className="pg-sub">
        {' '}
        · {status.documents} docs / {status.chunks} chunks
      </span>
    </div>
  );
}

function UploadCard(props: { onChanged: () => void }) {
  const previewing = useViewer() !== '';
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [track, setTrack] = useState<MemoryTrack>('knowledge');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();

  async function submit(docs: { name: string; content: string }[]) {
    setBusy(true);
    setMsg(undefined);
    const done: string[] = [];
    try {
      for (const d of docs) {
        const r = await api.playgroundUpload({ ...d, track });
        done.push(`${r.name} (${r.chunks} chunks)`);
      }
      setMsg({ ok: true, text: `Uploaded ${done.join(', ')}` });
      setName('');
      setText('');
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) });
    } finally {
      setBusy(false);
      props.onChanged();
    }
  }

  async function onFiles(picked: File[]) {
    if (picked.length === 0) return;
    const tooBig = picked.find((f) => f.size > MAX_FILE_BYTES);
    if (tooBig) {
      setMsg({ ok: false, text: `${tooBig.name} is over ${MAX_FILE_BYTES / 1024 / 1024} MB` });
      return;
    }
    await submit(
      await Promise.all(picked.map(async (f) => ({ name: f.name, content: await f.text() }))),
    );
  }

  return (
    <section className="pg-card">
      <h2>Upload</h2>
      <FileDrop
        accept=".md,.markdown,.txt,.text,text/*"
        multiple
        disabled={busy || previewing}
        onFiles={(files) => void onFiles(files)}
      >
        <div className="pg-file">Drop files here, or click to choose</div>
      </FileDrop>
      <div className="pg-sub">or paste text</div>
      <TextInput
        aria-label="Document name"
        placeholder="name (e.g. design.md)"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <TextArea
        aria-label="Document text"
        rows={6}
        placeholder="Paste markdown or plain text…"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="pg-row">
        <SelectField
          label="Track"
          value={track}
          width={200}
          options={[
            { value: 'knowledge', label: 'track: knowledge' },
            { value: 'episodic', label: 'track: episodic' },
          ]}
          onChange={(v) => setTrack(v as MemoryTrack)}
        />
        <Button
          variant="primary"
          size="sm"
          disabled={busy || previewing || !text.trim()}
          onClick={() => void submit([{ name: name.trim() || 'pasted.md', content: text }])}
        >
          {busy ? 'Uploading…' : 'Add'}
        </Button>
      </div>
      {msg ? (
        <div className={msg.ok ? 'pg-ok' : 'pg-err'} role={msg.ok ? 'status' : 'alert'}>
          {msg.text}
        </div>
      ) : null}
    </section>
  );
}

function DocList(props: { docs: PlaygroundDocument[]; onChanged: () => void }) {
  const previewing = useViewer() !== '';
  const [error, setError] = useState<string>();
  async function remove(d: PlaygroundDocument) {
    if (!window.confirm(`Delete "${d.name}" and its ${d.chunks} chunks?`)) return;
    try {
      await api.playgroundDelete(d.id);
      setError(undefined);
    } catch (e) {
      setError(errMsg(e));
    }
    props.onChanged();
  }
  return (
    <section className="pg-card">
      <h2>Documents</h2>
      {error ? (
        <div className="pg-err" role="alert">
          {error}
        </div>
      ) : null}
      {props.docs.length === 0 ? (
        <div className="pg-sub">Nothing uploaded yet.</div>
      ) : (
        <ul className="pg-docs">
          {props.docs.map((d) => (
            <li key={d.id}>
              <div>
                <div className="pg-docname">{d.name}</div>
                <div className="pg-sub">
                  <span className={`pg-badge ${d.track}`}>{d.track}</span> {d.chunks} chunks ·{' '}
                  {d.chars.toLocaleString()} chars
                </div>
              </div>
              <Button
                variant="danger"
                size="sm"
                disabled={previewing}
                onClick={() => void remove(d)}
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RecallCard(props: {
  status?: PlaygroundStatus;
  hasDocs: boolean;
  onRecalled: () => void;
}) {
  const vectorOn = props.status?.vectorEnabled ?? false;
  const [query, setQuery] = useState('');
  const [k, setK] = useState(8);
  const [arms, setArms] = useState<Set<PlaygroundArm>>(
    new Set<PlaygroundArm>(['fts', 'vector', 'graph_fts', 'graph_expand']),
  );
  const [weights, setWeights] = useState<Partial<Record<PlaygroundArm, string>>>({});
  const [tracks, setTracks] = useState<Set<MemoryTrack>>(
    new Set<MemoryTrack>(['knowledge', 'episodic']),
  );
  const [adaptive, setAdaptive] = useState(true);
  const [ruleExpand, setRuleExpand] = useState(false);
  const [compare, setCompare] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<PlaygroundRecallResult>();

  const runnable = useMemo(
    () => SEED_ARMS.some((a) => arms.has(a) && (a !== 'vector' || vectorOn)),
    [arms, vectorOn],
  );

  function toggle<T>(set: Set<T>, v: T, apply: (s: Set<T>) => void) {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    apply(next);
  }

  async function run() {
    setBusy(true);
    setError(undefined);
    try {
      const w: Partial<Record<PlaygroundArm, number>> = {};
      for (const [arm, raw] of Object.entries(weights)) {
        if (raw !== undefined && raw.trim() !== '') w[arm as PlaygroundArm] = Number(raw);
      }
      setResult(
        await api.playgroundRecall({
          query,
          k,
          arms: ARMS.map((a) => a.id).filter((a) => arms.has(a)),
          ...(Object.keys(w).length > 0 ? { weights: w } : {}),
          // Both tracks selected == no filter, so leave it off the request.
          ...(tracks.size === 1 ? { tracks: [...tracks] } : {}),
          adaptiveFusion: adaptive,
          ruleExpand,
          compareArms: compare,
        }),
      );
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
      // A recall may have tripped (or cleared) the vector-arm degrade; re-read the banner.
      props.onRecalled();
    }
  }

  const canRun = !busy && query.trim() !== '' && runnable && tracks.size > 0;

  return (
    <>
      <section className="pg-card">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canRun) void run();
          }}
        >
          <div className="pg-row">
            <TextInput
              className="pg-query"
              aria-label="Query"
              placeholder={
                props.hasDocs ? 'Ask something your documents answer…' : 'Upload a document first'
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="submit" disabled={!canRun}>
              {busy ? 'Searching…' : 'Recall'}
            </button>
          </div>

          <div className="pg-params">
            <fieldset>
              <legend>Retrieval arms</legend>
              {ARMS.map((a) => {
                const off = a.id === 'vector' && !vectorOn;
                return (
                  <div key={a.id} className="pg-arm">
                    <CheckField
                      title={off ? 'No embedder configured' : a.hint}
                      className={off ? 'pg-dim' : ''}
                      checked={arms.has(a.id) && !off}
                      disabled={off}
                      onChange={() => toggle(arms, a.id, setArms)}
                    >
                      {a.label}
                    </CheckField>
                    <NumberInput
                      className="pg-weight"
                      width={64}
                      min={0}
                      step={0.1}
                      aria-label={`${a.label} weight`}
                      placeholder="w"
                      title="RRF weight override (blank = default)"
                      disabled={off || !arms.has(a.id)}
                      value={weights[a.id] ?? ''}
                      onChange={(e) => setWeights({ ...weights, [a.id]: e.target.value })}
                    />
                  </div>
                );
              })}
            </fieldset>
            <fieldset>
              <legend>Options</legend>
              <div>
                top-k
                <NumberInput
                  className="pg-weight"
                  width={64}
                  type="number"
                  min={1}
                  max={50}
                  value={k}
                  onChange={(e) => setK(Number(e.target.value) || 1)}
                />
              </div>
              <CheckField
                title="Scale each arm's RRF weight by its score-shape confidence; powers the explain panel"
                checked={adaptive}
                onChange={setAdaptive}
              >
                adaptive fusion
              </CheckField>
              <CheckField
                title="Zero-cost synonym / entity query expansion"
                checked={ruleExpand}
                onChange={setRuleExpand}
              >
                rule expand
              </CheckField>
              <CheckField
                title="Re-run each arm alone to show per-arm ranks (extra queries)"
                checked={compare}
                onChange={setCompare}
              >
                per-arm ranks
              </CheckField>
            </fieldset>
            <fieldset>
              <legend>Tracks</legend>
              {(['knowledge', 'episodic'] as const).map((t) => (
                <CheckField
                  key={t}
                  checked={tracks.has(t)}
                  onChange={(_c) => toggle(tracks, t, setTracks)}
                >
                  {t}
                </CheckField>
              ))}
            </fieldset>
          </div>
          {!runnable ? (
            <div className="pg-err" role="alert">
              Pick at least one of fts / graph_fts{vectorOn ? ' / vector' : ''}. graph_expand only
              widens the others.
            </div>
          ) : null}
        </form>
      </section>

      {error ? (
        <div className="pg-err" role="alert">
          {error}
        </div>
      ) : null}
      {result ? <Results result={result} /> : null}
    </>
  );
}

function Results({ result }: { result: PlaygroundRecallResult }) {
  // One scale for every hit's bars, so bar lengths compare across hits.
  const maxContribution = Math.max(
    ...result.hits.flatMap((h) =>
      Object.values(h.explain?.streams ?? {}).map((c) => c.contribution),
    ),
    1e-9,
  );
  return (
    <section>
      <div className="pg-sub pg-results-head">
        {result.hits.length} hits in {result.tookMs} ms · arms: {result.arms.join(', ')}
      </div>
      {result.fusion ? <FusionSummary fusion={result.fusion} /> : null}
      {result.hits.length === 0 ? (
        <div className="empty">No hits. Try other words, or enable more arms.</div>
      ) : null}
      {result.hits.map((h) => (
        <Hit
          key={h.id}
          hit={h}
          arms={result.arms}
          maxContribution={maxContribution}
          weights={result.fusion?.weights}
        />
      ))}
    </section>
  );
}

function queryShape(f: PlaygroundFusion['features']): string {
  if (!f) return '';
  const kind = f.looksQuestion ? 'question' : f.looksKeyword ? 'keyword' : 'sentence';
  return `${kind} · ~${f.wordCount} words`;
}

/** Query-level: how much each arm counts in this recall. Identical for every hit, so shown once. */
function FusionSummary({ fusion }: { fusion: PlaygroundFusion }) {
  const entries = Object.entries(fusion.weights);
  const maxW = Math.max(...entries.map(([, w]) => w), 1e-9);
  return (
    <div className="pg-card pg-fusion">
      <div className="pg-fusion-head">
        <strong>Arm weights for this query</strong>
        {fusion.features ? (
          <span className="pg-sub">query read as {queryShape(fusion.features)}</span>
        ) : null}
      </div>
      <div className="pg-weights">
        {entries.map(([arm, w]) => (
          <Tip key={arm} tip={weightReason(fusion, arm)}>
            <div className="pg-wrow">
              <span>{arm}</span>
              <span className="pg-bar">
                <i style={{ width: `${Math.round((w / maxW) * 100)}%` }} />
              </span>
              <span className="pg-sub">{w > 0 ? w.toFixed(2) : 'no hits'}</span>
            </div>
          </Tip>
        ))}
      </div>
    </div>
  );
}

function Hit(props: {
  hit: PlaygroundHit;
  arms: PlaygroundArm[];
  maxContribution: number;
  weights?: Record<string, number>;
}) {
  const { hit, arms, maxContribution, weights } = props;
  const [open, setOpen] = useState(false);
  const long = hit.text.length > 320;
  const streams = hit.explain?.streams;
  const rrf = streams ? Object.values(streams).reduce((n, c) => n + c.contribution, 0) : undefined;
  // Arms that ran in the fused pool; graph_expand has no per-hit RRF term.
  const fusedArms = arms.filter((a) => a !== 'graph_expand' && (weights ? a in weights : true));
  return (
    <article className="pg-hit">
      <header>
        <span className="pg-rank">#{hit.rank}</span>
        <strong>{hit.docName ?? hit.id}</strong>
        {hit.chunkIndex !== undefined ? (
          <span className="pg-sub">
            chunk {hit.chunkIndex + 1}/{hit.chunkCount}
          </span>
        ) : null}
        <span className={`pg-badge ${hit.track}`}>{hit.track}</span>
        <span className="pg-spacer" />
        <Tip
          tip={'score = fused RRF blended with recency / frequency / salience by the memory ranker'}
        >
          <span className="pg-sub">
            score {hit.score.toFixed(4)}
            {rrf !== undefined ? ` · RRF ${rrf.toFixed(4)}` : ''} · {hit.tokenCount} tok
          </span>
        </Tip>
      </header>
      {hit.headingPath?.length ? (
        <Tip tip={'Heading path, indexed together with the chunk'}>
          <div className="pg-sub pg-crumb">{hit.headingPath.join(' › ')}</div>
        </Tip>
      ) : null}
      <p className={open || !long ? 'pg-text' : 'pg-text clamp'}>{hit.text}</p>
      {long ? (
        <Button variant="ghost" size="sm" onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show more'}
        </Button>
      ) : null}
      <footer>
        <div className="pg-why">
          <span className="pg-sub">why:</span> ranked best by{' '}
          <code>{hit.explain?.winnerRoute ?? hit.source}</code>
          {!streams && arms.includes('graph_expand') ? (
            <span className="pg-sub">— reached via graph_expand, no direct arm match</span>
          ) : null}
        </div>
        {streams ? (
          <div className="pg-contribs">
            {fusedArms.map((arm) => {
              const c = streams[arm];
              const solo = hit.armRanks?.[arm];
              return (
                <Tip
                  key={arm}
                  tip={
                    c
                      ? `${arm}: rank #${c.rank} in this arm, raw score ${c.score.toFixed(4)}; RRF term = weight / (60 + rank)`
                      : `${arm} did not return this hit`
                  }
                >
                  <div className={c ? 'pg-crow' : 'pg-crow pg-dim'}>
                    <span>{arm}</span>
                    <span className="pg-sub">{c ? `#${c.rank} · ${fmtRaw(c.score)}` : 'miss'}</span>
                    <span className="pg-bar">
                      {c ? (
                        <i
                          style={{
                            width: `${Math.round((c.contribution / maxContribution) * 100)}%`,
                          }}
                        />
                      ) : null}
                    </span>
                    <span className="pg-sub">{c ? `+${c.contribution.toFixed(4)}` : '—'}</span>
                    {solo !== undefined ? (
                      <Tip tip={'rank when this arm runs alone (top 50)'}>
                        <span className={solo ? 'pg-chip hit' : 'pg-chip'}>
                          solo {solo ? `#${solo}` : '—'}
                        </span>
                      </Tip>
                    ) : (
                      <span />
                    )}
                  </div>
                </Tip>
              );
            })}
          </div>
        ) : null}
      </footer>
    </article>
  );
}

function fmtRaw(score: number): string {
  return Math.abs(score) >= 100 ? score.toFixed(0) : score.toFixed(3);
}

function weightReason(fusion: PlaygroundFusion, arm: string): string {
  const r = fusion.reasons?.[arm];
  if (!r) return fusion.weights[arm] === 0 ? `${arm} returned no hits for this query` : arm;
  return `base ${r.base.toFixed(2)} × gap ${r.gapFactor.toFixed(2)} × coverage ${r.coverageFactor.toFixed(2)} → ${r.final.toFixed(2)}`;
}
