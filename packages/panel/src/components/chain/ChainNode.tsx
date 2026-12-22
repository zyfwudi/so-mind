import { AlertTriangle, Check, Minus } from 'lucide-react';
import type { PointerEvent } from 'react';
import { type ChainNode, KIND_META } from '../../lib/chain/graph';
import type { NodeRun } from '../../lib/chain/read';
import { KIND_ICON } from './kinds';
import { Tip } from '../ui/tip';

/** While a link is being made: whether this node would accept it. */
export type LinkHint = 'can' | 'cannot' | 'origin';

function RunMark({ run }: { run?: NodeRun }) {
  if (!run || run.state === 'idle') return null;
  if (run.state === 'running')
    return <span className="chain-spin" role="status" aria-label="Running" />;
  if (run.state === 'ok') return <Check size={14} strokeWidth={2.25} aria-label="Done" />;
  if (run.state === 'error') return <AlertTriangle size={14} strokeWidth={2} aria-label="Failed" />;
  return <Minus size={14} strokeWidth={2.25} aria-label="Skipped" />;
}

/** One card on the canvas. The body selects and drags; the two ports make links. */
export function ChainNodeView(props: {
  node: ChainNode;
  title: string;
  sub: string;
  issue?: string;
  run?: NodeRun;
  selected: boolean;
  link?: LinkHint;
  readOnly: boolean;
  /** Keep `sub` as the second line instead of the run message (the message moves to the hover text). */
  keepSub?: boolean;
  onBodyPointerDown: (e: PointerEvent) => void;
  onActivate: () => void;
  onOutPointerDown: (e: PointerEvent) => void;
}) {
  const { node, run } = props;
  const meta = KIND_META[node.kind];
  const Icon = KIND_ICON[node.kind];
  const state = run?.state ?? 'idle';
  const cls = [
    'chain-node',
    props.selected ? 'sel' : '',
    props.issue && state === 'idle' ? 'warn' : '',
    props.link ? `link-${props.link}` : '',
    `run-${state}`,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={cls}
      data-node-id={node.id}
      data-kind={node.kind}
      style={{ left: node.x, top: node.y }}
    >
      <Tip tip={props.keepSub && run?.message ? run.message : undefined}>
        <button
          type="button"
          className="chain-node-main"
          aria-pressed={props.selected}
          aria-label={`${meta.label}: ${props.title}`}
          onPointerDown={props.onBodyPointerDown}
          onClick={props.onActivate}
        >
          <span className="chain-node-head">
            <span className="chain-node-icon">
              <Icon size={14} strokeWidth={2} aria-hidden />
            </span>
            <span className="chain-node-kind">{meta.label}</span>
            <span className="chain-node-mark">
              <RunMark {...(run ? { run } : {})} />
            </span>
          </span>
          <span className="chain-node-title">{props.title}</span>
          <span className="chain-node-sub">
            {props.keepSub
              ? props.sub
              : (run?.message ?? (props.issue && state === 'idle' ? props.issue : props.sub))}
          </span>
        </button>
      </Tip>
      {meta.hasInput ? <span className="chain-port in" aria-hidden /> : null}
      {meta.hasOutput ? (
        <Tip tip={'Drag to another node, or click then click a node'}>
          <button
            type="button"
            className="chain-port out"
            aria-label={`Link from ${meta.label}`}
            disabled={props.readOnly}
            onPointerDown={props.onOutPointerDown}
          />
        </Tip>
      ) : null}
    </div>
  );
}
