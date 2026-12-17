import type { MemoryLayer } from '@so-memory/mem';
import { sectionHeadingPath, sectionRef } from '../knowledge/sections.js';
import { ORIGIN_WORKSPACES_METADATA_KEY } from '../layered-meta.js';
import {
  KIND_LESSON,
  KIND_METADATA_KEY,
  KIND_PERSONA,
  KIND_PROFILE,
  KIND_PROJECT_DOC,
  KIND_PROJECT_UNDERSTANDING,
  WORKSPACE_METADATA_KEY,
} from './types.js';

/**
 * One source a recall may draw from. A recall given a list of these returns only memories that
 * match at least one, and says which one each hit matched. Sources are a read-time scope for
 * trying a read path out; they never widen access (the ACL post-filter runs before this).
 */
export type RecallSource =
  | {
      /**
       * Conversation memory of one project: its raw sessions and the beliefs distilled from them.
       * `workspace: ''` is sessions recorded without one. The project's description, its
       * instruction files, lessons and the persona are separate sources below, because they are
       * read differently: some are injected whole, the rest found by the query.
       */
      type: 'workspace';
      workspace: string;
      /** Omitted → every layer. L0 is raw evidence and is only recalled when asked for here. */
      layers?: MemoryLayer[];
    }
  | {
      /** One imported document (every section of it, or the named sections). */
      type: 'document';
      /** `kdoc_<hash>` / `pgdoc_<hash>`, or the id of a single-memory document. */
      docId: string;
      /** Heading paths, matched by prefix: `['Goals']` takes `Goals` and everything under it. */
      sections?: string[][];
    }
  | {
      /** The description of one project. */
      type: 'project';
      workspace: string;
    }
  | {
      /** The instruction files (CLAUDE.md, AGENTS.md) read from one project. */
      type: 'project-docs';
      workspace: string;
    }
  | {
      /** Reusable lessons drawn from your sessions. Not tied to one project. */
      type: 'lessons';
    }
  | {
      /** The distilled persona and the profiles you wrote yourself. */
      type: 'persona';
    };

export interface SourceMatch {
  /** Index into the sources the recall was given. */
  index: number;
  type: RecallSource['type'];
}

interface Candidate {
  id: string;
  layer: MemoryLayer;
  track: 'episodic' | 'knowledge';
  metadata: unknown;
  kind?: string | undefined;
}

/** The memory kinds that are not conversation memory, each with its own source. */
const SEPARATE_KINDS: ReadonlySet<string> = new Set([
  KIND_PERSONA,
  KIND_PROFILE,
  KIND_LESSON,
  KIND_PROJECT_UNDERSTANDING,
  KIND_PROJECT_DOC,
]);

const kindOf = (c: Candidate, meta: Record<string, unknown>): string | undefined =>
  c.kind ?? (typeof meta[KIND_METADATA_KEY] === 'string' ? (meta[KIND_METADATA_KEY] as string) : undefined);

const ownWorkspace = (meta: Record<string, unknown>): string | undefined => {
  const w = meta[WORKSPACE_METADATA_KEY];
  return typeof w === 'string' ? w : undefined;
};

const asMeta = (m: unknown): Record<string, unknown> =>
  typeof m === 'object' && m !== null ? (m as Record<string, unknown>) : {};

const workspacesOf = (meta: Record<string, unknown>): string[] => {
  const own = meta[WORKSPACE_METADATA_KEY];
  const origin = meta[ORIGIN_WORKSPACES_METADATA_KEY];
  const out = new Set<string>();
  if (typeof own === 'string') out.add(own);
  if (Array.isArray(origin)) for (const w of origin) if (typeof w === 'string') out.add(w);
  return [...out];
};

/** Whether `path` is `prefix` or lies under it (case-insensitive, like the heading anchors). */
export function underHeading(path: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || prefix.length > path.length) return false;
  return prefix.every((p, i) => p.trim().toLowerCase() === (path[i] ?? '').trim().toLowerCase());
}

/** The document a memory belongs to: its section family, or itself when it is a single memory. */
export function documentIdOf(id: string, meta: Record<string, unknown>): string {
  return sectionRef(id, meta)?.docId ?? id;
}

/**
 * The first source `c` falls under, or undefined. A memory with no workspace tag belongs to the
 * `''` project, which is what older data is, so "no project" is a real choice and not a gap.
 */
export function matchSource(
  c: Candidate,
  sources: readonly RecallSource[],
): SourceMatch | undefined {
  const meta = asMeta(c.metadata);
  const kind = kindOf(c, meta);
  for (const [index, s] of sources.entries()) {
    if (s.type === 'workspace') {
      if (c.track !== 'episodic' || (kind && SEPARATE_KINDS.has(kind))) continue;
      if (s.layers && s.layers.length > 0 && !s.layers.includes(c.layer)) continue;
      const ws = workspacesOf(meta);
      if (s.workspace === '' ? ws.length === 0 : ws.includes(s.workspace)) {
        return { index, type: 'workspace' };
      }
    } else if (s.type === 'document') {
      if (c.track !== 'knowledge' || documentIdOf(c.id, meta) !== s.docId) continue;
      if (!s.sections || s.sections.length === 0) return { index, type: 'document' };
      const path = sectionHeadingPath(meta);
      if (s.sections.some((p) => underHeading(path, p))) return { index, type: 'document' };
    } else if (s.type === 'project') {
      if (kind === KIND_PROJECT_UNDERSTANDING && ownWorkspace(meta) === s.workspace) {
        return { index, type: 'project' };
      }
    } else if (s.type === 'project-docs') {
      if (kind === KIND_PROJECT_DOC && ownWorkspace(meta) === s.workspace) {
        return { index, type: 'project-docs' };
      }
    } else if (s.type === 'lessons') {
      if (kind === KIND_LESSON) return { index, type: 'lessons' };
    } else if (s.type === 'persona') {
      if (kind === KIND_PERSONA || kind === KIND_PROFILE) return { index, type: 'persona' };
    }
  }
  return undefined;
}

/** What a recall response adds to one hit when sources were given: which one it matched, and where in the document. */
export function hitSourceInfo(
  u: Candidate,
  sources: readonly RecallSource[] | undefined,
): { matched?: SourceMatch; headingPath?: string[] } {
  const meta = asMeta(u.metadata);
  const path = u.track === 'knowledge' ? sectionHeadingPath(meta) : [];
  const matched = sources && sources.length > 0 ? matchSource(u, sources) : undefined;
  return {
    ...(matched ? { matched } : {}),
    ...(path.length > 0 ? { headingPath: path } : {}),
  };
}

/** Whether a raw session record is named by a source that asks for L0 of its project. */
export const rawAllowed = (c: Candidate, sources: readonly RecallSource[]): boolean =>
  sources.some(
    (s) => s.type === 'workspace' && s.layers?.includes('L0') && matchSource(c, [s]) !== undefined,
  );

/** Whether any source asks for raw evidence, which the default recall hides. */
export const wantsRawEvidence = (sources: readonly RecallSource[]): boolean =>
  sources.some((s) => s.type === 'workspace' && s.layers?.includes('L0'));

/** Validate an untrusted `sources` value. Returns the typed list or a message for a 400. */
export function parseSources(raw: unknown): { ok: true; sources: RecallSource[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'sources must be an array' };
  if (raw.length === 0 || raw.length > 50) return { ok: false, error: 'sources needs 1 to 50 entries' };
  const layers = new Set(['L0', 'L1', 'L2']);
  const out: RecallSource[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return { ok: false, error: 'each source must be an object' };
    const s = item as Record<string, unknown>;
    if (s.type === 'workspace') {
      if (typeof s.workspace !== 'string') return { ok: false, error: 'workspace source needs a workspace string' };
      let ls: MemoryLayer[] | undefined;
      if (s.layers !== undefined) {
        if (!Array.isArray(s.layers) || !s.layers.every((l) => typeof l === 'string' && layers.has(l))) {
          return { ok: false, error: 'layers must be a subset of L0, L1, L2' };
        }
        ls = s.layers as MemoryLayer[];
      }
      out.push({ type: 'workspace', workspace: s.workspace, ...(ls ? { layers: ls } : {}) });
    } else if (s.type === 'document') {
      if (typeof s.docId !== 'string' || !s.docId) return { ok: false, error: 'document source needs a docId' };
      let sections: string[][] | undefined;
      if (s.sections !== undefined) {
        const ok =
          Array.isArray(s.sections) &&
          s.sections.every((p) => Array.isArray(p) && p.length > 0 && p.every((h) => typeof h === 'string'));
        if (!ok) return { ok: false, error: 'sections must be a list of heading paths' };
        sections = s.sections as string[][];
      }
      out.push({ type: 'document', docId: s.docId, ...(sections ? { sections } : {}) });
    } else if (s.type === 'project' || s.type === 'project-docs') {
      if (typeof s.workspace !== 'string' || !s.workspace) {
        return { ok: false, error: `${s.type} source needs a workspace` };
      }
      out.push({ type: s.type, workspace: s.workspace });
    } else if (s.type === 'lessons' || s.type === 'persona') {
      out.push({ type: s.type });
    } else {
      return {
        ok: false,
        error: 'source type must be workspace, document, project, project-docs, lessons or persona',
      };
    }
  }
  return { ok: true, sources: out };
}
