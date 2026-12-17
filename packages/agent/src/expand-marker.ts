import type { ExpandRef } from './agent-memory.js';
import type { UnifiedMemory } from './unified.js';

/**
 * Progressive-disclosure marker protocol (P3). An injected index item tells the
 * model how to pull its full body — `（需要正文时输出 <<expand:id>>）` — and the
 * model echoes `<<expand:ID>>` in its output when it wants that body. This
 * module is the pure, shell-agnostic parse/render of that protocol: both shells
 * (proxy response post-processing, Claude Code hook) share it rather than each
 * re-implementing a regex.
 *
 * `ID` grammar:
 *   - `<<expand:knowledge:the query text>>` → recall the knowledge track.
 *   - `<<expand:l0:mem_123>>`               → drill an episodic hit to L0 raw.
 *   - `<<expand:mem_123>>`                  → one memory, full body.
 *
 * Deliberately plain text — no MCP, no tool registration. The marker rides in
 * the model's normal output; the shell scans for it and injects the resolved
 * body into the next turn.
 */

/** The `<<expand:…>>` marker regex. Captures the inner ID (everything up to `>>`). */
const MARKER_RE = /<<expand:([^>]+)>>/g;

/** A parsed expand marker: the resolvable {@link ExpandRef} plus its raw marker text. */
export interface ExpandRequest {
  /** The resolvable reference handed to `AgentMemory.expandReference`. */
  ref: ExpandRef;
  /** The exact marker string as it appeared (`<<expand:…>>`), for dedup / display. */
  marker: string;
}

/** Map a raw marker ID to an {@link ExpandRef}, honoring the `knowledge:` / `l0:` prefixes. */
function idToRef(rawId: string): ExpandRef | undefined {
  const id = rawId.trim();
  if (!id) return undefined;
  const knowledge = /^knowledge:(.+)$/s.exec(id);
  if (knowledge) {
    const query = knowledge[1].trim();
    return query ? { query, track: 'knowledge' } : undefined;
  }
  const l0 = /^l0:(.+)$/s.exec(id);
  if (l0) {
    const target = l0[1].trim();
    return target ? { id: target, track: 'episodic', toLayer: 'L0' } : undefined;
  }
  return { id };
}

/**
 * Parse every `<<expand:…>>` marker out of a block of model text into resolvable
 * requests, de-duplicated by marker so the same body isn't fetched twice when a
 * model repeats itself. Order of first appearance is preserved. Malformed /
 * empty ids are skipped.
 */
export function parseExpandMarkers(text: string): ExpandRequest[] {
  if (!text) return [];
  const out: ExpandRequest[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(MARKER_RE)) {
    const marker = match[0];
    if (seen.has(marker)) continue;
    const ref = idToRef(match[1]);
    if (!ref) continue;
    seen.add(marker);
    out.push({ ref, marker });
  }
  return out;
}

/** Heading for the injected expansion block, so the model sees where the bodies came from. */
export const EXPANDED_HEADING = '## Expanded memory (so-memory)';

/**
 * Render resolved expansions into an injection block. Each group is the full
 * body/bodies for one marker, tagged with that marker so the model can tie the
 * expansion back to its request. Empty groups (a stale marker that resolved to
 * nothing) are dropped. Returns '' when there's nothing to inject.
 */
export function renderExpanded<M extends Record<string, unknown> = Record<string, unknown>>(
  results: Array<{ marker: string; memories: UnifiedMemory<M>[] }>,
): string {
  const blocks: string[] = [];
  for (const { marker, memories } of results) {
    if (memories.length === 0) continue;
    const bodies = memories.map((m) => m.content.trim()).filter(Boolean);
    if (bodies.length === 0) continue;
    blocks.push(`${marker}\n${bodies.join('\n\n')}`);
  }
  return blocks.length > 0 ? `${EXPANDED_HEADING}\n${blocks.join('\n\n')}` : '';
}
