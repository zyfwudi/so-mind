export function trigrams(s: string): string[] {
  if (s.length < 3) return s.length > 0 ? [s] : [];
  const out: string[] = [];
  for (let i = 0; i <= s.length - 3; i++) out.push(s.slice(i, i + 3));
  return out;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const m = a.length;
  const n = b.length;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

export function rankCandidates(
  input: string,
  candidates: Map<string, number>,
  maxDistance?: number,
): Array<{ term: string; distance: number; overlap: number }> {
  const inputLen = input.length;
  const threshold = maxDistance ?? Math.max(1, Math.floor(inputLen / 3));
  const ranked: Array<{ term: string; distance: number; overlap: number }> = [];
  for (const [term, overlap] of candidates) {
    const d = levenshtein(input, term);
    if (d <= threshold) ranked.push({ term, distance: d, overlap });
  }
  ranked.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    if (a.overlap !== b.overlap) return b.overlap - a.overlap;
    return a.term.length - b.term.length;
  });
  return ranked;
}
