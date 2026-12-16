import type { VerdictLabel, VerdictResult } from './heuristic-verdict';
import type { ForgettableMemory } from './types';

// A verdict may return just a label or a labelled result carrying the reason
// it decided. The latter lets explainable sweeps surface *why* a pair was
// called a contradiction.
export type Verdict<T> = (a: T, b: T) => VerdictLabel | VerdictResult;

export interface ContradictionPair<T extends ForgettableMemory> {
  a: T;
  b: T;
  similarity: number;
  // 'graph': supplied by a caller's `pairProvider` from knowledge-graph conflicts.
  method: 'jaccard' | 'vector' | 'graph';
  // How the pair relates. Jaccard can only assert duplication; vector +
  // verdict can distinguish 'contradiction'. Undefined when no verdict ran.
  relation?: 'duplicate' | 'contradiction';
  // Human-readable reason from the verdict (e.g. "opposite:broke/fixed").
  verdictReason?: string;
  // Side that holds the current fact, when the detector knows it. Absent ⇒ the
  // more recently updated memory wins.
  winner?: 'a' | 'b';
}

function normalizeVerdict(v: VerdictLabel | VerdictResult): VerdictResult {
  return typeof v === 'string' ? { label: v } : v;
}

function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2),
  );
}

export function jaccardSim(a: string, b: string): number {
  const sa = tokens(a);
  const sb = tokens(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// Uses concept-index pruning so we never run the full
// O(N^2) scan when items have concept tags.
export function findJaccardDuplicates<T extends ForgettableMemory>(
  items: T[],
  threshold = 0.9,
): Array<ContradictionPair<T>> {
  const conceptIndex = new Map<string, T[]>();
  for (const m of items) {
    for (const c of m.concepts ?? []) {
      const key = c.toLowerCase();
      const bucket = conceptIndex.get(key);
      if (bucket) bucket.push(m);
      else conceptIndex.set(key, [m]);
    }
  }

  const tokenCache = new Map<string, Set<string>>();
  for (const m of items) tokenCache.set(m.id, tokens(m.content));

  const seen = new Set<string>();
  const pairs: Array<ContradictionPair<T>> = [];

  // No-concept items still need checking — fall back to full scan once.
  const buckets = conceptIndex.size > 0 ? Array.from(conceptIndex.values()) : [items];

  for (const bucket of buckets) {
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = bucket[i];
        const b = bucket[j];
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sa = tokenCache.get(a.id);
        const sb = tokenCache.get(b.id);
        if (!sa || !sb || sa.size === 0 || sb.size === 0) continue;
        let inter = 0;
        for (const w of sa) if (sb.has(w)) inter++;
        const sim = inter / (sa.size + sb.size - inter);
        if (sim >= threshold) {
          // Jaccard is token-overlap only — it can assert duplication but
          // never contradiction.
          pairs.push({
            a,
            b,
            similarity: sim,
            method: 'jaccard',
            relation: 'duplicate',
          });
        }
      }
    }
  }
  return pairs;
}

// Surfaces *semantic equivalence* Jaccard misses (vector cosine catches
// "the build is broken" ≈ "the build failed"), and — when a `verdict` is
// supplied — separates duplication from logical contradiction (P vs ¬P).
// The verdict's three states are threaded through: 'unrelated' vetoes the
// pair entirely, 'contradiction'/'duplicate' become `pair.relation`. Without
// a verdict, `relation` is left undefined and behaviour matches the old
// dedup-only path.
export function findVectorDuplicates<T extends ForgettableMemory>(
  items: T[],
  threshold = 0.92,
  verdict?: Verdict<T>,
): Array<ContradictionPair<T>> {
  const eligible: Array<{ item: T; embedding: number[] }> = [];
  for (const m of items) {
    if (m.embedding && m.embedding.length > 0) {
      eligible.push({ item: m, embedding: m.embedding });
    }
  }
  const pairs: Array<ContradictionPair<T>> = [];
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const a = eligible[i];
      const b = eligible[j];
      const sim = cosineSim(a.embedding, b.embedding);
      if (sim < threshold) continue;
      if (!verdict) {
        pairs.push({ a: a.item, b: b.item, similarity: sim, method: 'vector' });
        continue;
      }
      const { label, reason } = normalizeVerdict(verdict(a.item, b.item));
      if (label === 'unrelated') continue;
      pairs.push({
        a: a.item,
        b: b.item,
        similarity: sim,
        method: 'vector',
        relation: label,
        verdictReason: reason,
      });
    }
  }
  return pairs;
}
