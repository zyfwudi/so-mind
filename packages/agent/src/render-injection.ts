import { type AssembledContext, INDEX_ENTRY_METADATA_KEY } from './assemble-context.js';
import type { UnifiedMemory } from './unified.js';

/** Heading for the stable (cross-turn) block. */
export const STABLE_HEADING = '## Durable context (so-memory)';
/** Heading for the per-turn dynamic recall block. */
export const DYNAMIC_HEADING = '## Relevant memory from past sessions (so-memory)';

/**
 * A memory belongs in the STABLE prefix only when nothing about the turn decides it: the items
 * injected whole (pinned: persona, profile, current project) and the cold-start index entries.
 * An L2 that a query happened to find is dynamic, or the prefix would change with the query and
 * bust the upstream KV cache. Lessons, L1 atoms, L0 turns and recalled knowledge bodies are
 * dynamic for the same reason.
 */
function isStable(u: UnifiedMemory, pinnedIds: Set<string>): boolean {
  return pinnedIds.has(u.id) || u.metadata?.[INDEX_ENTRY_METADATA_KEY] === true;
}

/** Render one packed item — layer-prefixed; a degraded item shows its ref form verbatim. */
function renderItem(
  u: UnifiedMemory,
  index: number,
  expandHint: (id: string) => string = defaultExpandHint,
): string {
  // A persona is the highest-value stable item — label it explicitly rather
  // than as a bare `[L2]` so the model (and anyone auditing the injection)
  // sees it's the durable user/project profile, not a generic distillation.
  const tag =
    u.kind === 'persona'
      ? 'Persona'
      : u.kind === 'profile'
        ? 'Profile'
        : u.kind === 'project-understanding'
          ? 'Project'
          : u.kind === 'lesson'
            ? 'Lesson'
            : u.layer;
  // A stale persona is still the best profile we have; say so instead of hiding it.
  const staleNote = u.kind === 'persona' && u.stale ? '（可能已过期，请下钻核对）' : '';
  const line = `${index + 1}. [${tag}]${staleNote} ${u.content.trim()}`;
  // A degraded item is an index entry: only its summary is here. Tell the model
  // how to pull the full body on demand (drill-down protocol, aligned with the
  // proxy / hook `<<expand:id>>` handling — see P3 expandReference).
  return u.degraded ? `${line} ${expandHint(u.id)}` : line;
}

/** How the model gets an index item's body: it writes a marker, the shell resolves it next turn. */
function defaultExpandHint(id: string): string {
  return `（需要正文时输出 <<expand:${id}>>）`;
}

/**
 * The stable/dynamic split of an assembled context, as two rendered blocks.
 * Either is '' when empty so a consumer can skip that tier. Shared between the
 * proxy (which maps it to a protocol `InjectionPlan` for cache-hot handling)
 * and the Claude Code hook (which joins both into one `additionalContext`).
 */
export interface InjectionParts {
  stablePrefix: string;
  dynamicContext: string;
}

/**
 * Split an `AssembledContext` (already token-budgeted, reference-degraded and
 * explainable) into stable + dynamic rendered blocks. Pure — no IO. The single
 * source of truth for the injection layering; downstream shells adapt it to
 * their transport.
 */
export function renderInjectionParts(
  assembled: AssembledContext,
  opts: { expandHint?: (id: string) => string } = {},
): InjectionParts {
  const render = (u: UnifiedMemory, i: number) => renderItem(u, i, opts.expandHint);
  // `pinned` is an assembly reason, not a UnifiedMemory field, so recover the
  // pinned ids from the explainability trace.
  const pinnedIds = new Set(
    assembled.reasons.filter((r) => r.reason === 'pinned').map((r) => r.id),
  );

  const stable: UnifiedMemory[] = [];
  const dynamic: UnifiedMemory[] = [];
  for (const u of assembled.items) {
    (isStable(u, pinnedIds) ? stable : dynamic).push(u);
  }

  const stablePrefix = stable.length ? `${STABLE_HEADING}\n${stable.map(render).join('\n')}` : '';
  const dynamicContext = dynamic.length
    ? `${DYNAMIC_HEADING}\n${dynamic.map(render).join('\n')}`
    : '';

  return { stablePrefix, dynamicContext };
}

/**
 * Join the two parts into one injection text (stable prefix first, then the
 * dynamic tail), or `undefined` when both are empty. Used by shells that inject
 * a single string (Claude Code `additionalContext`) rather than a layered plan.
 */
export function joinInjectionParts(parts: InjectionParts): string | undefined {
  const blocks = [parts.stablePrefix, parts.dynamicContext].filter((b) => b.length > 0);
  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}
