import { Check, Pin, X } from 'lucide-react';
import type { ChainNode } from '../../lib/chain/graph';
import { type ReadResult, sourceLabel } from '../../lib/chain/read';
import { KIND_ICON } from './kinds';
import { Tip } from '../ui/tip';

const LAYER_NAME = { L0: 'Evidence', L1: 'Belief', L2: 'Profile' } as const;
const WHOLE_NAME: Record<string, string> = {
  persona: 'Persona',
  profile: 'Profile',
  'project-understanding': 'Project',
};

/** What a try-run of a read chain found: per-source totals, then every hit with where it came from and why it is readable. */
export function ReadResultView(props: { result: ReadResult; onSelect: (id: string) => void }) {
  const { result } = props;
  const pct =
    result.budget > 0 ? Math.min(100, Math.round((result.used / result.budget) * 100)) : 0;
  const fit = result.hits.filter((h) => h.injected).length;
  return (
    <section className="chain-result" aria-label="Recall result">
      <header className="chain-result-head">
        <h3>What an agent would get</h3>
        <span className="dim">
          {result.whole.length} whole, {fit} of {result.hits.length} found fit
        </span>
        <Tip tip={`${result.used} / ${result.budget} tokens`}>
          <div
            className="chain-budget"
            role="img"
            aria-label={`${result.used} of ${result.budget} tokens used`}
          >
            <span style={{ width: `${pct}%` }} />
          </div>
        </Tip>
        <span className="dim chain-budget-text">
          {result.used}/{result.budget} tokens
        </span>
      </header>

      <ul className="chain-result-sources">
        {result.perSource.map((s) => (
          <li key={s.node.id}>
            <SourceChip node={s.node} />
            <span className="dim">
              {s.found} {s.found === 1 ? 'memory' : 'memories'}, {s.injected} injected
            </span>
          </li>
        ))}
      </ul>

      {result.whole.length > 0 ? (
        <div className="chain-result-block">
          <h4>
            <Pin size={12} strokeWidth={2.25} aria-hidden /> Handed over whole, every turn
          </h4>
          <ol className="chain-hits">
            {result.whole.map(({ item, from }) => (
              <li key={item.id} className="chain-hit in whole">
                <div className="chain-hit-head">
                  <Tip tip={'Always in the context'}>
                    <span className="chain-hit-mark">
                      <Pin size={11} strokeWidth={2.5} />
                    </span>
                  </Tip>
                  <strong className="chain-hit-title">{item.title}</strong>
                  <span className="chain-hit-tags">
                    <span className="chain-tag">{WHOLE_NAME[item.kind] ?? item.kind}</span>
                    <span className="chain-tag soft">{item.tokenCount} tok</span>
                  </span>
                </div>
                <p className="chain-hit-snippet">{item.snippet}</p>
                <div className="chain-hit-why dim">
                  <button
                    type="button"
                    className="chain-link"
                    onClick={() => props.onSelect(from.id)}
                  >
                    from {sourceLabel(from)}
                  </button>
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {result.hits.length > 0 || result.whole.length === 0 ? (
        <h4 className="chain-result-sub">Found by the query</h4>
      ) : null}
      {result.hits.length === 0 ? (
        <p className="dim chain-result-none">
          Nothing matched. Try other words, widen the layers, or pick a different section.
        </p>
      ) : (
        <ol className="chain-hits">
          {result.hits.map(({ hit, from, injected }) => (
            <li key={hit.id} className={injected ? 'chain-hit in' : 'chain-hit out'}>
              <div className="chain-hit-head">
                <Tip tip={injected ? 'Injected' : 'Over the budget'}>
                  <span className="chain-hit-mark">
                    {injected ? (
                      <Check size={13} strokeWidth={2.5} />
                    ) : (
                      <X size={13} strokeWidth={2.5} />
                    )}
                  </span>
                </Tip>
                <strong className="chain-hit-title">{hit.title}</strong>
                <span className="chain-hit-tags">
                  <span className="chain-tag">
                    {hit.track === 'knowledge' ? 'Knowledge' : LAYER_NAME[hit.layer]}
                  </span>
                  {hit.headingPath && hit.headingPath.length > 0 ? (
                    <span className="chain-tag soft">{hit.headingPath.join(' › ')}</span>
                  ) : null}
                  <span className="chain-tag soft">{hit.tokenCount} tok</span>
                  <span className="chain-tag soft">score {hit.score.toFixed(3)}</span>
                </span>
              </div>
              <p className="chain-hit-snippet">{hit.snippet}</p>
              <div className="chain-hit-why dim">
                {from ? (
                  <button
                    type="button"
                    className="chain-link"
                    onClick={() => props.onSelect(from.id)}
                  >
                    from {sourceLabel(from)}
                  </button>
                ) : (
                  <span>source not reported</span>
                )}
                <span>
                  · readable because {hit.access.rule}
                  {hit.source ? ` · found by ${hit.source}` : ''}
                </span>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function SourceChip({ node }: { node: ChainNode }) {
  const Icon = KIND_ICON[node.kind];
  return (
    <span className={`chain-source-chip k-${node.kind}`}>
      <Icon size={12} strokeWidth={2} aria-hidden />
      {sourceLabel(node)}
    </span>
  );
}
