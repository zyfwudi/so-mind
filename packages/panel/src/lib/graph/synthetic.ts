/**
 * Synthetic graphs for tests and benchmarks. Real note and knowledge graphs have a
 * heavy-tailed degree distribution (a few hubs, many leaves) and clusters (folders), so
 * these use preferential attachment inside clusters plus a few cross-cluster links.
 */

/** Small deterministic PRNG so a benchmark or test sees the same graph every run. */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

export interface SyntheticGraph {
  n: number;
  edges: Int32Array;
  /** Cluster (folder) of each node. */
  group: Uint16Array;
}

export function syntheticGraph(
  n: number,
  opts: { clusters?: number; avgDegree?: number; seed?: number } = {},
): SyntheticGraph {
  const clusters = opts.clusters ?? Math.max(3, Math.round(Math.sqrt(n) / 4));
  const perNode = Math.max(1, Math.round((opts.avgDegree ?? 3) / 2));
  const rand = rng(opts.seed ?? 7);
  const group = new Uint16Array(n);
  const edges: number[] = [];
  const ends: number[][] = Array.from({ length: clusters }, () => []);
  for (let i = 0; i < n; i++) {
    const g = Math.floor(rand() * clusters);
    group[i] = g;
    const pool = ends[g] as number[];
    const links = i === 0 ? 0 : perNode;
    for (let k = 0; k < links; k++) {
      // Preferential attachment: pick an endpoint of an earlier edge, so hubs emerge.
      const other =
        pool.length > 0 && rand() < 0.85
          ? (pool[Math.floor(rand() * pool.length)] as number)
          : Math.floor(rand() * i);
      if (other !== i) {
        edges.push(i, other);
        pool.push(i, other);
      }
    }
    if (pool.length === 0) pool.push(i);
  }
  return { n, edges: Int32Array.from(edges), group };
}
