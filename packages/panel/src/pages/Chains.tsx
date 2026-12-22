import { Copy, Plus, Trash2, Workflow } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useFeedback } from '../components/ui/feedback';
import { Button, EmptyState, PageHeader } from '../components/ui/primitives';
import { type ChainGraph, defaultChain, emptyChain } from '../lib/chain/graph';
import { MAX_CHAINS, duplicateChain, listChains, removeChain, saveChain } from '../lib/chain/store';
import { chainSummary } from '../lib/chain/summary';
import { useChainData } from '../lib/chain/useChainData';
import { timeAgo } from '../lib/format';

/** Every saved chain, newest first, with the buttons to open, copy and delete each, and to start a new one. */
export function Chains() {
  const { toast, confirm } = useFeedback();
  const navigate = useNavigate();
  const [chains, setChains] = useState<ChainGraph[]>(() => listChains());
  const { workspaces, loading } = useChainData(
    useCallback((m: string) => toast('error', m), [toast]),
  );
  const refresh = () => setChains(listChains());
  const full = chains.length >= MAX_CHAINS;

  const create = (g: ChainGraph) => {
    const saved = saveChain(g);
    if (!saved)
      return toast(
        'error',
        full
          ? `You can keep ${MAX_CHAINS} chains. Delete one first.`
          : 'Could not save: browser storage is unavailable or full',
      );
    navigate(`/chains/${encodeURIComponent(saved.id)}`);
  };

  /** The usual first chain: persona handed over, and the project's memory and lessons searched. */
  const newDefault = () =>
    create(defaultChain(workspaces.find((w) => w.key)?.key ?? workspaces[0]?.key));
  const newBlank = () => create(emptyChain());

  const copy = (c: ChainGraph) => {
    if (!duplicateChain(c.id))
      return toast(
        'error',
        full ? `You can keep ${MAX_CHAINS} chains. Delete one first.` : 'Could not copy this chain',
      );
    refresh();
    toast('success', 'Copied');
  };

  const remove = async (c: ChainGraph) => {
    const ok = await confirm({
      title: `Delete “${c.name}”?`,
      body: 'This removes the chain from this browser. It does not touch any memory.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    removeChain(c.id);
    refresh();
  };

  const rows = useMemo(() => chains.map((c) => ({ c, s: chainSummary(c) })), [chains]);

  return (
    <section className="page chain-list-page">
      <PageHeader
        title="Memory chains"
        subtitle="What an agent reads each turn: some of it handed over whole, the rest found by the query. Build as many as you need."
        actions={
          <>
            <Button icon={Plus} disabled={loading || full} onClick={newBlank}>
              Blank chain
            </Button>
            <Button variant="primary" icon={Plus} disabled={loading || full} onClick={newDefault}>
              New from default
            </Button>
          </>
        }
      />

      <p className="dim chain-default-note">
        The default hands your persona over whole on every turn, and has the query search the
        project’s conversation memory and your lessons.
      </p>

      {rows.length === 0 ? (
        <EmptyState
          icon={Workflow}
          title="No chains yet"
          hint="Start from the default, or build one from a blank canvas."
          action={
            <Button variant="primary" icon={Plus} disabled={loading} onClick={newDefault}>
              New from default
            </Button>
          }
        />
      ) : (
        <ul className="chain-list" aria-label="Saved chains">
          {rows.map(({ c, s }) => (
            <li key={c.id} className="chain-list-row">
              <button
                type="button"
                className="chain-list-main"
                onClick={() => navigate(`/chains/${encodeURIComponent(c.id)}`)}
                aria-label={`Open ${c.name}`}
              >
                <span className="chain-list-name">{c.name}</span>
                <span className="chain-list-meta dim">
                  {c.nodes.length} nodes · {s.recalls} {s.recalls === 1 ? 'recall' : 'recalls'}
                  {c.updatedAt > 0 ? ` · ${timeAgo(c.updatedAt)}` : ''}
                </span>
                <span className="chain-list-how">
                  {s.whole.length > 0 ? (
                    <span className="chain-list-group">
                      <span className="chain-list-tag whole">Whole</span>
                      {s.whole.join(', ')}
                    </span>
                  ) : null}
                  {s.searched.length > 0 ? (
                    <span className="chain-list-group">
                      <span className="chain-list-tag query">By query</span>
                      {s.searched.join(', ')}
                    </span>
                  ) : null}
                  {s.whole.length === 0 && s.searched.length === 0 ? (
                    <span className="chain-list-empty">Nothing linked yet</span>
                  ) : null}
                </span>
              </button>
              <div className="chain-list-actions">
                <Button size="sm" onClick={() => navigate(`/chains/${encodeURIComponent(c.id)}`)}>
                  Open
                </Button>
                <Button size="sm" icon={Copy} disabled={full} onClick={() => copy(c)}>
                  Copy
                </Button>
                <Button size="sm" variant="danger" icon={Trash2} onClick={() => void remove(c)}>
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
