import { Check, Eye } from 'lucide-react';
import { Popover } from 'shineout';
import { useEffect, useState } from 'react';
import { api, viewer } from '../api/client';
import type { AgentFacet } from '../api/types';
import { useViewer } from '../lib/useViewer';
import { Tip } from './ui/tip';

/** Short, readable form of a derived agent id: `proj-a-dde90bf4283f` → `proj-a`. */
export const agentLabel = (id: string): string => id.replace(/-[0-9a-f]{12}$/, '') || id;

/**
 * Rail button that opens the "view as" picker. Choosing an agent previews exactly
 * what that agent can read; nothing is ever written in a preview.
 */
export function ViewerMenu() {
  const active = useViewer();
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<AgentFacet[]>();
  const [failed, setFailed] = useState(false);

  // Load lazily, each time the menu opens, so new agents appear without a reload.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setFailed(false);
    api
      .agents()
      .then((a) => live && setAgents(a))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [open]);

  const pick = (id: string) => {
    viewer.set(id);
    setOpen(false);
  };

  // shineout's Popover anchors to its parent element, so it renders inside `.viewer`.
  return (
    <div className="viewer">
      <Tip tip={active ? `Previewing as ${agentLabel(active)}` : 'View as another agent'}>
        <button
          type="button"
          className={active ? 'nav-item on' : 'nav-item'}
          aria-label="View as another agent"
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <Eye size={18} strokeWidth={1.75} aria-hidden />
        </button>
      </Tip>

      <Popover
        trigger="click"
        position="right-top"
        visible={open}
        onVisibleChange={setOpen}
        destroy
        style={{ padding: 0 }}
      >
        <div className="viewer-pop" role="menu" aria-label="View as">
          <p className="viewer-head">View as</p>
          <p className="dim viewer-note">Read-only preview of what an agent can see.</p>
          {failed ? <p className="dim viewer-note">Could not load agents.</p> : null}
          {agents && agents.length === 0 ? <p className="dim viewer-note">No agents yet.</p> : null}
          <ul>
            {agents?.map((a) => {
              const chosen = a.self ? active === '' : active === a.id;
              return (
                <li key={a.id}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={chosen}
                    className={chosen ? 'viewer-row on' : 'viewer-row'}
                    onClick={() => pick(a.self ? '' : a.id)}
                  >
                    <span className="viewer-name">{agentLabel(a.id)}</span>
                    {a.self ? <span className="viewer-tag">this panel</span> : null}
                    <span className="dim">{a.count}</span>
                    {chosen ? <Check size={14} strokeWidth={2} aria-hidden /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </Popover>
    </div>
  );
}
