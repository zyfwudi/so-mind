export class SynonymRegistry {
  private map = new Map<string, Set<string>>();

  add(term: string, synonyms: string[]): void {
    const key = term.toLowerCase();
    const set = this.map.get(key) ?? new Set<string>();
    set.add(key);
    for (const s of synonyms) set.add(s.toLowerCase());
    this.map.set(key, set);
    for (const s of synonyms) {
      const lower = s.toLowerCase();
      const other = this.map.get(lower) ?? new Set<string>();
      other.add(key);
      other.add(lower);
      for (const x of synonyms) other.add(x.toLowerCase());
      this.map.set(lower, other);
    }
  }

  expand(term: string): string[] {
    const key = term.toLowerCase();
    const set = this.map.get(key);
    if (!set) return [key];
    return Array.from(set);
  }

  has(term: string): boolean {
    return this.map.has(term.toLowerCase());
  }
}
