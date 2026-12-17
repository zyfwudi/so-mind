import { PROJECT_FACTS_MAX, PROJECT_MAX_CHARS } from '../distill/policy.js';
import {
  EDITED_AT_METADATA_KEY,
  HISTORY_METADATA_KEY,
  ORIGIN_WORKSPACES_METADATA_KEY,
  pushHistory,
} from '../layered-meta.js';
import { type ProjectDoc, readProjectDocs } from '../project-docs.js';
import type { UnifiedMemory } from '../unified.js';
import { AgentMemoryPersona } from './persona.js';
import {
  KIND_METADATA_KEY,
  KIND_PROJECT_DOC,
  KIND_PROJECT_UNDERSTANDING,
  KIND_SESSION_SUMMARY,
  ORIGIN_EXTERNAL,
  ORIGIN_METADATA_KEY,
  PROJECT_DOC_HASH_METADATA_KEY,
  PROJECT_DOC_NAME_METADATA_KEY,
  PROJECT_DOC_TRUNCATED_METADATA_KEY,
  WORKSPACE_METADATA_KEY,
} from './types.js';
import { readKind } from './helpers.js';

/** Why a project description could not be generated, in words the panel can show as they are. */
export class ProjectUnderstandingError extends Error {
  constructor(
    message: string,
    readonly reason: 'no-model' | 'no-material' | 'busy',
  ) {
    super(message);
    this.name = 'ProjectUnderstandingError';
  }
}

/** What the panel shows of one project: the description and the instruction files as last read. */
export interface ProjectView<M extends Record<string, unknown>> {
  understanding?: UnifiedMemory<M>;
  docs: UnifiedMemory<M>[];
}

export class AgentMemoryProject<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryPersona<M> {
  /**
   * Store the instruction files read from a project root, but only the ones that changed since
   * the last read. A file that has since disappeared keeps its last text; it is not deleted
   * behind the person's back. Returns the names it wrote.
   */
  async syncProjectDocs(
    workspace: string,
    docs: readonly ProjectDoc[],
  ): Promise<{ written: string[] }> {
    const written: string[] = [];
    for (const d of docs) {
      const id = this.projectDocId(workspace, d.name);
      const prior = await this.memory.docStore.get(id);
      const meta = (prior?.metadata ?? {}) as Record<string, unknown>;
      if (prior && meta[PROJECT_DOC_HASH_METADATA_KEY] === d.hash) continue;
      await this.remember({
        id,
        content: d.content,
        layer: 'L2',
        salience: 1,
        visibility: 'private',
        metadata: {
          [KIND_METADATA_KEY]: KIND_PROJECT_DOC,
          [ORIGIN_METADATA_KEY]: ORIGIN_EXTERNAL,
          [WORKSPACE_METADATA_KEY]: workspace,
          [PROJECT_DOC_NAME_METADATA_KEY]: d.name,
          [PROJECT_DOC_HASH_METADATA_KEY]: d.hash,
          [PROJECT_DOC_TRUNCATED_METADATA_KEY]: d.truncated,
        } as unknown as M,
      });
      written.push(d.name);
    }
    return { written };
  }

  /** Read the files at `root` and store what changed. A project with no such files writes nothing. */
  async syncProjectDocsFrom(workspace: string, root: string): Promise<{ written: string[] }> {
    return this.syncProjectDocs(workspace, await readProjectDocs(root));
  }

  /**
   * Write the project's description, replacing the earlier one (its text goes to `history`).
   * Used for what a person types and for what the model produced.
   */
  async saveProjectUnderstanding(
    workspace: string,
    content: string,
    opts: { generated?: boolean; sourceIds?: string[] } = {},
  ): Promise<{ id: string }> {
    const text = content.trim();
    if (!text) throw new Error('AgentMemory.saveProjectUnderstanding: empty content');
    const id = this.projectUnderstandingId(workspace);
    const prior = await this.memory.docStore.get(id);
    const meta = (prior?.metadata ?? {}) as Record<string, unknown>;
    const res = await this.remember({
      id,
      content: text,
      layer: 'L2',
      salience: 1,
      visibility: 'private',
      ...(opts.sourceIds && opts.sourceIds.length > 0 ? { sourceIds: opts.sourceIds } : {}),
      metadata: {
        ...meta,
        [KIND_METADATA_KEY]: KIND_PROJECT_UNDERSTANDING,
        [ORIGIN_METADATA_KEY]: ORIGIN_EXTERNAL,
        [WORKSPACE_METADATA_KEY]: workspace,
        // A hand edit is marked, so a later generation can tell the person's words from the model's.
        ...(opts.generated ? {} : { [EDITED_AT_METADATA_KEY]: new Date().toISOString() }),
        ...(prior && prior.pageContent !== text
          ? {
              [HISTORY_METADATA_KEY]: pushHistory(meta[HISTORY_METADATA_KEY], {
                content: prior.pageContent,
                at: new Date().toISOString(),
                ...(typeof meta[EDITED_AT_METADATA_KEY] === 'string' ? { edited: true } : {}),
              }),
            }
          : {}),
      } as unknown as M,
    });
    return { id: res.id || id };
  }

  /** The description and instruction files of one project, or nothing when there are none yet. */
  async projectView(workspace: string): Promise<ProjectView<M>> {
    const understanding = await this.get(this.projectUnderstandingId(workspace));
    const docs: UnifiedMemory<M>[] = [];
    for (const name of ['CLAUDE.md', 'AGENTS.md']) {
      const d = await this.get(this.projectDocId(workspace, name));
      if (d) docs.push(d);
    }
    return { ...(understanding ? { understanding } : {}), docs };
  }

  /**
   * Ask the model for a description of the project from what its sessions established and its
   * instruction files. Refuses, with a reason, when there is no model or nothing to describe,
   * rather than storing an invented or empty text. Facts are the project's work facts, newest
   * first; personal facts and session recaps are not about the project and are left out.
   */
  async generateProjectUnderstanding(
    workspace: string,
  ): Promise<{ id: string; mode: 'first' | 'update' }> {
    const summarize = this.projectSummarizer;
    if (!summarize) {
      throw new ProjectUnderstandingError(
        'No chat model is configured, so a description cannot be generated.',
        'no-model',
      );
    }
    const out = await this.withDerivedLock(async () => {
      const facts = await this.projectFacts(workspace);
      const view = await this.projectView(workspace);
      const docs = view.docs.map((d) => ({
        name: String((d.metadata as Record<string, unknown>)[PROJECT_DOC_NAME_METADATA_KEY] ?? ''),
        content: d.content,
      }));
      if (facts.length === 0 && docs.length === 0) {
        throw new ProjectUnderstandingError(
          'Nothing to describe yet: no instruction files were read and no sessions in this project produced facts.',
          'no-material',
        );
      }
      const prior = view.understanding?.content;
      const text = (
        await summarize({
          facts: facts.map((f) => f.content),
          docs,
          ...(prior ? { prior } : {}),
        })
      )
        .trim()
        .slice(0, PROJECT_MAX_CHARS);
      if (!text) throw new Error('The model returned an empty description.');
      const saved = await this.saveProjectUnderstanding(workspace, text, {
        generated: true,
        sourceIds: facts.map((f) => f.id),
      });
      return { id: saved.id, mode: prior ? ('update' as const) : ('first' as const) };
    });
    if (!out) {
      throw new ProjectUnderstandingError(
        'Another process is writing derived memory. Try again in a moment.',
        'busy',
      );
    }
    return out;
  }

  /** Live work facts distilled from this project's sessions, newest first, capped. */
  private async projectFacts(workspace: string): Promise<Array<{ id: string; content: string }>> {
    const ds = this.memory.docStore;
    if (!ds.listAll) return [];
    const found: Array<{ id: string; content: string; at: number }> = [];
    for await (const [id, doc] of ds.listAll()) {
      const meta = doc.metadata as Record<string, unknown>;
      if (meta.layer !== 'L1' || meta.factType !== 'work_fact') continue;
      if (readKind(meta) === KIND_SESSION_SUMMARY || meta.supersededBy != null) continue;
      const origin = meta[ORIGIN_WORKSPACES_METADATA_KEY];
      if (!Array.isArray(origin) || !origin.includes(workspace)) continue;
      const u = await this.get(id);
      if (!u) continue;
      const at = Date.parse(String(meta.contentUpdatedAt ?? meta.createdAt ?? '')) || 0;
      found.push({ id, content: doc.pageContent, at });
    }
    return found
      .sort((a, b) => b.at - a.at)
      .slice(0, PROJECT_FACTS_MAX)
      .map(({ id, content }) => ({ id, content }));
  }
}
