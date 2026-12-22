import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { MemoryItem, MemoryLayer } from '../api/types';
import { evidenceSummary, memoryHeading, parseEvidence } from '../lib/evidence';
import { L2_LABEL, type LineageNode, buildLineage, l2KindOf, pathTo } from '../lib/lineage';
import { TIER_LABEL } from '../lib/access';
import { timeAgo } from '../lib/format';

const LAYER_TAG: Record<MemoryLayer, string> = { L2: 'Profile', L1: 'Belief', L0: 'Evidence' };

/** Profiles → beliefs → evidence, each folding open to what it was built from. */
export function LineageTree(props: {
  items: MemoryItem[];
  activeId?: string;
  onOpen: (id: string) => void;
}) {
  const { roots } = useMemo(() => buildLineage(props.items), [props.items]);
  const [open, setOpen] = useState<Set<string>>(new Set());

  // Reveal the open memory: every ancestor on its path unfolds.
  useEffect(() => {
    if (!props.activeId) return;
    const trail = pathTo(roots, props.activeId);
    if (trail.length > 1) setOpen((s) => new Set([...s, ...trail.slice(0, -1)]));
  }, [props.activeId, roots]);

  const toggle = (id: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <ul className="lineage">
      {roots.map((n) => (
        <Row key={n.item.id} node={n} depth={0} open={open} onToggle={toggle} {...props} />
      ))}
    </ul>
  );
}

function Row(props: {
  node: LineageNode;
  depth: number;
  open: Set<string>;
  onToggle: (id: string) => void;
  activeId?: string;
  onOpen: (id: string) => void;
}) {
  const { node, depth } = props;
  const { item } = node;
  const folded = node.children.length > 0;
  const expanded = folded && props.open.has(item.id);
  const title = useMemo(
    () =>
      item.layer === 'L0'
        ? evidenceSummary(parseEvidence(item.content))
        : memoryHeading(item.content, item.title),
    [item.layer, item.content, item.title],
  );
  return (
    <li>
      <div
        className={item.id === props.activeId ? 'lin-row on' : 'lin-row'}
        style={{ paddingLeft: `calc(var(--row-pad) + ${depth} * var(--tree-step))` }}
      >
        {folded ? (
          <button
            type="button"
            className="lin-chev"
            aria-label={expanded ? 'Collapse' : 'Expand'}
            onClick={() => props.onToggle(item.id)}
          >
            {expanded ? (
              <ChevronDown size={13} strokeWidth={1.75} />
            ) : (
              <ChevronRight size={13} strokeWidth={1.75} />
            )}
          </button>
        ) : (
          <span className="lin-chev" aria-hidden />
        )}
        <button
          type="button"
          className="lin-main"
          aria-current={item.id === props.activeId ? 'true' : undefined}
          onClick={() => props.onOpen(item.id)}
        >
          <span className={`lin-tag lin-${item.layer}`}>
            {item.layer === 'L2' ? L2_LABEL[l2KindOf(item)] : LAYER_TAG[item.layer]}
          </span>
          <span className="lin-title">{title}</span>
          {folded ? <span className="lin-n">{node.children.length}</span> : null}
          {item.sharing.tier === 'private' ? null : (
            <Users
              size={11}
              strokeWidth={1.75}
              className="lin-share"
              aria-label={`Shared: ${TIER_LABEL[item.sharing.tier]}`}
            />
          )}
          <span className="lin-time">{timeAgo(item.updatedAt)}</span>
        </button>
      </div>
      {expanded ? (
        <ul>
          {node.children.map((c) => (
            <Row key={c.item.id} {...props} node={c} depth={depth + 1} />
          ))}
          {node.missing > 0 ? (
            <li
              className="lin-missing"
              style={{ paddingLeft: `calc(var(--row-pad) + ${depth + 1} * var(--tree-step))` }}
            >
              {node.missing} more not loaded or deleted
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}
