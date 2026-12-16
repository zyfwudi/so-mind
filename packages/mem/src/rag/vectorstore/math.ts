export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`cosineSimilarity: dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

export function makeCosineScorer(query: Float32Array): (v: Float32Array) => number {
  let qSum = 0;
  for (let i = 0; i < query.length; i++) qSum += query[i] * query[i];
  const qNorm = Math.sqrt(qSum);
  return (v: Float32Array): number => {
    if (v.length !== query.length) {
      throw new Error(`cosineSimilarity: dimension mismatch (${query.length} vs ${v.length})`);
    }
    let dot = 0;
    let nb = 0;
    for (let i = 0; i < query.length; i++) {
      dot += query[i] * v[i];
      nb += v[i] * v[i];
    }
    const denom = qNorm * Math.sqrt(nb);
    return denom === 0 ? 0 : dot / denom;
  };
}

export function l2Normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum);
  if (norm === 0) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

export function mmr(
  query: Float32Array,
  candidates: Array<{ id: string; vector: Float32Array; baseScore: number }>,
  k: number,
  lambda = 0.5,
): Array<{ id: string; score: number }> {
  if (candidates.length === 0 || k <= 0) return [];
  const selected: typeof candidates = [];
  const remaining = candidates.slice();
  const queryScores = new Map(remaining.map((c) => [c.id, cosineSimilarity(query, c.vector)]));

  while (selected.length < k && remaining.length > 0) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const relev = queryScores.get(cand.id) ?? 0;
      let maxSimToSelected = 0;
      for (const s of selected) {
        const sim = cosineSimilarity(cand.vector, s.vector);
        if (sim > maxSimToSelected) maxSimToSelected = sim;
      }
      const score = lambda * relev - (1 - lambda) * maxSimToSelected;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    selected.push(remaining[bestIdx]);
    remaining.splice(bestIdx, 1);
  }

  return selected.map((s) => ({ id: s.id, score: queryScores.get(s.id) ?? 0 }));
}

export function matchesFilter<T extends { metadata: Record<string, unknown> }>(
  record: T,
  filter: ((r: T) => boolean) | Record<string, unknown> | undefined,
): boolean {
  if (!filter) return true;
  if (typeof filter === 'function') return filter(record);
  for (const [k, v] of Object.entries(filter)) {
    if (record.metadata[k] !== v) return false;
  }
  return true;
}
