import {
  type LessonInput,
  type LessonRecallInput,
  type LessonHit,
  type AgentRememberResult,
  KIND_METADATA_KEY,
  KIND_LESSON,
} from './types.js';
import { readKind } from './helpers.js';
import { AgentMemoryForget } from './forget.js';
import { type UnifiedMemory, hydrateShallow } from '../unified.js';
import { forgetView } from '../derived-lock.js';
import { FACET_KEY_METADATA_KEY, contentFacetKey, newBeliefId } from '../layered-meta.js';

export class AgentMemoryLessons<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryForget<M> {
  /**
   * Save a lesson: a cross-session principle ("do X when Y") stored as an L2
   * memory of `kind: 'lesson'` in the main store, so it is searched, decayed,
   * ACL-checked and cascade-deleted like every other memory. Saving the same
   * principle again reinforces the existing one instead of adding a copy.
   * New lessons are `private` unless the caller shares them (same rule as
   * `remember`).
   */
  async saveLesson(input: LessonInput): Promise<AgentRememberResult & { reinforced?: boolean }> {
    const content = input.content.trim();
    if (!content) throw new Error('AgentMemory.saveLesson: empty content');
    const shares =
      (input.visibility !== undefined && input.visibility !== 'private') ||
      (input.scopeTags && input.scopeTags.length > 0);
    const facetKey = contentFacetKey(content);
    const meta = {
      [KIND_METADATA_KEY]: KIND_LESSON,
      [FACET_KEY_METADATA_KEY]: facetKey,
      lessonSource: input.source ?? 'manual',
      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
      ...(input.context ? { context: input.context } : {}),
      ...(input.project ? { project: input.project } : {}),
    };
    const write = async (id: string, extra: Record<string, unknown>, sourceIds?: string[]) =>
      this.remember({
        id,
        content,
        layer: 'L2',
        salience: input.confidence ?? 0.5,
        ...(sourceIds && sourceIds.length > 0 ? { sourceIds } : {}),
        ...(input.scopeTags ? { scopeTags: input.scopeTags } : {}),
        visibility: input.visibility ?? (shares ? undefined : 'private'),
        metadata: { ...meta, ...extra } as unknown as M,
      });

    // Look for the same principle among lessons this caller can already read.
    const existing = (await this.findLessonByFacet(facetKey)) ?? undefined;
    if (existing) {
      const prev = (existing.metadata ?? {}) as Record<string, unknown>;
      const reinforcements =
        (typeof prev.reinforcements === 'number' ? prev.reinforcements : 0) + 1;
      const res = await write(
        existing.id,
        { ...prev, reinforcements, lastReinforcedAt: new Date().toISOString() },
        [...new Set([...existing.sourceIds, ...(input.sourceIds ?? [])])],
      );
      await this.reinforceLedger(existing.id);
      return { ...res, reinforced: true };
    }
    return write(newBeliefId(), { reinforcements: 0 }, input.sourceIds);
  }

  /** A readable, live lesson with this facet key, if any. */
  private async findLessonByFacet(facetKey: string): Promise<UnifiedMemory<M> | undefined> {
    if (!this.forgetLedger) return undefined;
    const rows = (await forgetView(this.forgetLedger).list()).filter(
      (r) => !r.deleted && r.layer === 'L2',
    );
    const docs = await this.memory.docStore.mget(rows.map((r) => r.id));
    for (let i = 0; i < rows.length; i++) {
      const d = docs[i];
      const meta = d?.metadata as Record<string, unknown> | undefined;
      if (!d || readKind(meta) !== KIND_LESSON || meta?.[FACET_KEY_METADATA_KEY] !== facetKey)
        continue;
      const u = hydrateShallow<M>(d, { id: rows[i].id, score: 1, source: 'lesson' });
      // Another owner's private lesson is not ours to reinforce; fall through
      // and write our own copy.
      if (this.passesScope(u, 'agent', undefined)) return u;
    }
    return undefined;
  }

  /**
   * Lessons relevant to `query`, best first. Goes through the normal hybrid
   * recall (FTS with Chinese segmentation, vector, graph) restricted to lesson
   * memories, so only a lesson that actually matches the query comes back;
   * there is no "top-N by confidence" fallback.
   */
  async recallLessons(input: LessonRecallInput): Promise<LessonHit[]> {
    const query = input.query.trim();
    if (!query) return [];
    const limit = input.limit ?? 5;
    const minVector = input.minVectorScore ?? 0.35;
    const hits = await this.recall(query, {
      k: Math.max(limit * 4, 20),
      readOnly: true,
      excludeRaw: true,
      preferDerived: false,
      tracks: ['episodic'],
      explain: true,
    });
    const out: LessonHit[] = [];
    for (const h of hits) {
      const meta = h.doc.metadata as Record<string, unknown>;
      if (readKind(meta) !== KIND_LESSON) continue;
      if (input.project && meta.project !== input.project) continue;
      // Relevance gate: a lexical match, or a vector match above the floor.
      const streams = h.explain?.streams ?? {};
      const lexical = streams.fts !== undefined;
      const vector = streams.vector?.score ?? 0;
      if (!lexical && vector < minVector) continue;
      out.push({ id: h.id, content: h.doc.pageContent, score: h.score, metadata: meta });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Bump a lesson's reinforcement (it proved useful again). Unknown or unreadable ids return false. */
  async strengthenLesson(lessonId: string): Promise<boolean> {
    const u = await this.get(lessonId);
    if (!u || u.kind !== KIND_LESSON) return false;
    const prev = (u.metadata ?? {}) as Record<string, unknown>;
    await this.remember({
      id: lessonId,
      content: u.content,
      layer: 'L2',
      sourceIds: u.sourceIds,
      metadata: {
        ...prev,
        reinforcements: (typeof prev.reinforcements === 'number' ? prev.reinforcements : 0) + 1,
        lastReinforcedAt: new Date().toISOString(),
      } as unknown as M,
    });
    await this.reinforceLedger(lessonId);
    return true;
  }

  /** Reward a memory that proved useful again: restart its decay clock and lift its strength. */
  private async reinforceLedger(id: string): Promise<void> {
    if (!this.forgetLedger) return;
    const row = await this.forgetLedger.get(id);
    if (!row || row.deleted) return;
    await this.forgetLedger.set(id, {
      ...row,
      lastAccessedAt: new Date().toISOString(),
      accessCount: row.accessCount + 1,
      reinforcements: row.reinforcements + 1,
      strength: Math.min(1, row.strength + 0.1 * (1 - row.strength) + 0.1),
    });
  }

  // --------------------------------------------------------------------
  // Graph — remember while extracting entities into the knowledge graph
  // --------------------------------------------------------------------
}
