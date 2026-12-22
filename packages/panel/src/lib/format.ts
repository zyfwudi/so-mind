/** "3 minutes ago" style label; falls back to a date once it is more than a week old. */
export function timeAgo(ms: number | undefined, now = Date.now()): string {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 8) return `${d} d ago`;
  return new Date(ms).toLocaleDateString();
}

/** `1234` → `1,234`. */
export const count = (n: number): string => n.toLocaleString();

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One-line plain preview of markdown: drops heading marks, emphasis, link syntax and code fences. */
export function plainPreview(md: string, max = 160): string {
  const text = md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!?\[\[?([^\]|]+)(?:\|[^\]]*)?\]\]?(?:\([^)]*\))?/g, '$1')
    .replace(/[*_`>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
