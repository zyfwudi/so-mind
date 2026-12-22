import { useCallback, useEffect, useState } from 'react';
import { api, authToken } from '../api/client';
import type { AgentFacet, PlaygroundStatus } from '../api/types';
import { AccessCard } from '../components/AccessCard';
import { ChatSettingsCard } from '../components/ChatSettingsCard';
import { useFeedback } from '../components/ui/feedback';
import { Button, Card, PageHeader, Segmented } from '../components/ui/primitives';
import { count, errMsg, timeAgo } from '../lib/format';
import { type Theme, useTheme } from '../lib/theme';
import { TextInput } from '../components/ui/fields';

type Conn =
  | { state: 'checking' }
  | { state: 'down'; reason: string }
  | { state: 'up'; status: PlaygroundStatus };

export function Settings() {
  const { toast } = useFeedback();
  const [theme, , setTheme] = useTheme();
  const [token, setToken] = useState(authToken.get());
  const [conn, setConn] = useState<Conn>({ state: 'checking' });
  const [agents, setAgents] = useState<AgentFacet[]>([]);

  const check = useCallback(async () => {
    setConn({ state: 'checking' });
    try {
      setConn({ state: 'up', status: await api.playgroundStatus() });
      // The agent list is extra detail: failing to load it must not mark the server as down.
      setAgents(await api.agents().catch(() => []));
    } catch (e) {
      setConn({ state: 'down', reason: errMsg(e) });
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  async function saveToken() {
    authToken.set(token.trim());
    toast('success', token.trim() ? 'Token saved for this tab' : 'Token cleared');
    await check();
  }

  return (
    <div className="page">
      <PageHeader title="Settings" subtitle="Connection, access and appearance for this panel." />

      <div className="stack settings">
        <Card title="Connection">
          <ConnectionView conn={conn} agents={agents} />
          <div className="row settings-actions">
            <Button size="sm" onClick={() => void check()}>
              Check again
            </Button>
          </div>
        </Card>

        <AccessCard />

        <ChatSettingsCard />

        <Card title="Access token">
          <p className="dim settings-lede">
            Only needed when the server was started with a token (
            <code>SO_MIND_PLAYGROUND_TOKEN</code>). It is kept in this browser tab only and is
            sent as a bearer header, never in a URL.
          </p>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void saveToken();
            }}
          >
            <TextInput
              type="password"
              aria-label="Access token"
              autoComplete="off"
              placeholder="Paste token"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <Button type="submit" variant="primary">
              Save
            </Button>
            {authToken.get() ? (
              <Button
                variant="ghost"
                onClick={() => {
                  setToken('');
                  authToken.set('');
                  toast('info', 'Token cleared');
                  void check();
                }}
              >
                Clear
              </Button>
            ) : null}
          </form>
        </Card>

        <Card title="Appearance">
          <div className="settings-line">
            <div>
              <strong>Theme</strong>
              <p className="dim">Follows your system until you choose one.</p>
            </div>
            <Segmented<Theme>
              label="Theme"
              value={theme}
              onChange={setTheme}
              options={[
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
              ]}
            />
          </div>
        </Card>
      </div>
    </div>
  );
}

const AGENTS_SHOWN = 6;

function ConnectionView({ conn, agents }: { conn: Conn; agents: AgentFacet[] }) {
  if (conn.state === 'checking') return <p className="dim">Checking…</p>;
  if (conn.state === 'down') {
    return (
      <div className="settings-status">
        <span className="conn-dot bad" />
        <div>
          <strong>Server unreachable</strong>
          <p className="dim">{conn.reason}</p>
          <p className="dim">
            Start it with <code>so-mind-playground</code>; it listens on 127.0.0.1:8787.
          </p>
        </div>
      </div>
    );
  }
  const s = conn.status;
  // Keyword-only is a configuration, not a fault: the server itself is reachable.
  const tone = s.vectorEnabled && s.vectorDegraded ? 'degraded' : 'ok';
  return (
    <div className="settings-status">
      <span className={`conn-dot ${tone}`} />
      <div>
        <strong>Connected</strong>
        <dl className="meta settings-meta">
          <div>
            <dt>Search</dt>
            <dd>
              {!s.vectorEnabled
                ? 'Keyword and graph only'
                : s.vectorDegraded
                  ? 'Vector arm degraded, running on keywords and graph'
                  : 'Hybrid: keyword, graph and vector'}
            </dd>
          </div>
          <div>
            <dt>Embedder</dt>
            <dd>{s.vectorEnabled ? `${s.embedder} (${s.dimensions} dimensions)` : 'None'}</dd>
          </div>
          <div>
            <dt>Agents</dt>
            <dd>
              {agents.length === 0 ? (
                'None yet'
              ) : (
                <>
                  {agents.length} writing to this store
                  <ul className="settings-agents">
                    {agents.slice(0, AGENTS_SHOWN).map((a) => (
                      <li key={a.id}>
                        <span>{a.id}</span>
                        <span className="dim">
                          {count(a.count)} memories
                          {a.latestAt ? `, active ${timeAgo(a.latestAt)}` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {agents.length > AGENTS_SHOWN ? (
                    <span className="dim">+{agents.length - AGENTS_SHOWN} more</span>
                  ) : null}
                </>
              )}
            </dd>
          </div>
        </dl>
      </div>
    </div>
  );
}
