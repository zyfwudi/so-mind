import { Laptop, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { LocalInfo } from '../../api/sched';
import { sched } from '../../api/sched';
import { errMsg } from '../../lib/format';
import { openFor, shortPath } from '../../lib/sched/local';
import { Badge, Button, Card } from '../ui/primitives';
import { Tip } from '../ui/tip';

/**
 * What this machine can run, always on screen: the coding agents found and the folders they know.
 * It is the same detection the task card uses, shown on its own so it never depends on a click.
 */
export function LocalMachine() {
  const [info, setInfo] = useState<LocalInfo>();
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  async function detect(refresh: boolean) {
    setChecking(true);
    try {
      setInfo(await sched.local(refresh));
      setError(undefined);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setChecking(false);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: detect once when the page opens
  useEffect(() => {
    void detect(false);
  }, []);

  return (
    <Card title="This machine" className="sched-machine">
      <div className="sched-machine-head">
        <Laptop size={16} strokeWidth={1.75} aria-hidden />
        <span className="dim">
          Coding agents found here, and the ones open right now. Tasks run on these.
        </span>
        <Button size="sm" icon={RefreshCw} disabled={checking} onClick={() => void detect(true)}>
          {checking ? 'Checking…' : 'Detect again'}
        </Button>
      </div>
      {error ? (
        <p className="dim" role="alert">
          Could not look for agents. {error}
        </p>
      ) : !info ? (
        <p className="dim">Looking…</p>
      ) : (
        <>
          <ul className="sched-machine-agents" aria-label="Agents found">
            {info.agents.map((a) => (
              <li key={a.id}>
                <strong>{a.label}</strong>
                {a.installed ? (
                  <Badge tone="accent">{a.version ? `v${a.version}` : 'installed'}</Badge>
                ) : (
                  <Badge>not found</Badge>
                )}
              </li>
            ))}
          </ul>
          {!info.can_run ? (
            <p className="sched-warn" role="status">
              This scheduler does not start programs on the machine it runs on, so tasks cannot run
              here.
            </p>
          ) : null}
          <h3 className="sched-machine-sub">Open right now ({info.running.length})</h3>
          {info.running.length === 0 ? (
            <p className="dim-faint">
              No Claude Code or Codex session is open in a terminal. Start one, then choose Detect
              again, and its folder is offered first when you run a task.
            </p>
          ) : (
            <ul className="sched-machine-folders" aria-label="Open sessions">
              {info.running.map((r) => (
                <Tip key={`${r.agent}:${r.path}`} tip={r.path}>
                  <li>
                    <strong>{r.name}</strong>
                    <span className="dim">{shortPath(r.path)}</span>
                    <span className="sched-machine-seen">
                      <Badge tone="accent">
                        {info.agents.find((a) => a.id === r.agent)?.label ?? r.agent}
                      </Badge>
                      <Badge>{openFor(r.started_ago_s)}</Badge>
                    </span>
                  </li>
                </Tip>
              ))}
            </ul>
          )}
          <div className="row sched-machine-more">
            <Button size="sm" variant="ghost" onClick={() => setShowHistory((v) => !v)}>
              {showHistory
                ? 'Hide folders used before'
                : `Show folders used before (${info.workspaces.length})`}
            </Button>
          </div>
          {showHistory ? (
            info.workspaces.length === 0 ? (
              <p className="dim-faint">
                None yet. A folder appears here after you have used Claude Code or Codex in it.
              </p>
            ) : (
              <ul className="sched-machine-folders" aria-label="Folders used before">
                {info.workspaces.map((w) => (
                  <Tip key={w.path} tip={w.path}>
                    <li>
                      <strong>{w.name}</strong>
                      <span className="dim">{shortPath(w.path)}</span>
                      <span className="sched-machine-seen">
                        {w.seen_by.map((id) => (
                          <Badge key={id}>
                            {info.agents.find((a) => a.id === id)?.label ?? id}
                          </Badge>
                        ))}
                      </span>
                    </li>
                  </Tip>
                ))}
              </ul>
            )
          ) : null}
        </>
      )}
    </Card>
  );
}
