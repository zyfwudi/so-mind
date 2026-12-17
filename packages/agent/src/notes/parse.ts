/** Metadata keys for the note-style fields the panel edits. */
export const FOLDER_METADATA_KEY = 'folder' as const;
export const TAGS_METADATA_KEY = 'tags' as const;
export const LINKS_METADATA_KEY = 'links' as const;
export const TITLE_KEY = 'title' as const;

const FENCE = /^(```|~~~)[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?=\n|$)|$)/gm;
const INLINE_CODE = /`[^`\n]*`/g;
// `#` must start a token: not mid-word, not a heading (`# x`), not a URL fragment.
const TAG = /(?<![\p{L}\p{N}_&/#:])#([\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu;
const WIKILINK = /\[\[([^[\]|#\n]+?)(?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\]/g;

/** Blank out code so `#include` or `[[x]]` inside it is not read as a tag or link. */
function stripCode(text: string): string {
  return text.replace(FENCE, '').replace(INLINE_CODE, '');
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}

/** `#tag` occurrences in prose, lowercased and de-duplicated. Pure numbers are not tags. */
export function extractTags(text: string): string[] {
  const out: string[] = [];
  for (const m of stripCode(text).matchAll(TAG)) {
    const tag = (m[1] ?? '').replace(/[/-]+$/, '').toLowerCase();
    if (tag && /\D/.test(tag)) out.push(tag);
  }
  return uniq(out);
}

/**
 * Tags a memory carries. Only notes (what the author wrote) have them: imported
 * documents are full of `#` that is not a tag, such as CSS colours in design guides.
 */
export function tagsOf(memory: { kind?: string; content: string }): string[] {
  return memory.kind === 'note' ? extractTags(memory.content) : [];
}

/** Targets of `[[title]]`, `[[title|alias]]` and `[[title#heading]]`, trimmed and de-duplicated. */
export function extractLinks(text: string): string[] {
  const out: string[] = [];
  for (const m of stripCode(text).matchAll(WIKILINK)) {
    const target = (m[1] ?? '').trim();
    if (target) out.push(target);
  }
  return uniq(out);
}

/** A reference one piece of text makes to another document, optionally to a heading inside it. */
export interface Ref {
  /** Title or file name the link names; for a markdown link, its last path segment without `.md`. */
  target: string;
  /** Heading inside the target: `[[Doc#Heading]]` or `[x](doc.md#heading)`. */
  anchor?: string;
  /** `wiki` is deliberate and may name a note that does not exist yet; `md` is a relative path. */
  via: 'wiki' | 'md';
}

const WIKIREF = /\[\[([^[\]|#\n]+?)(?:#([^[\]|\n]*))?(?:\|[^[\]\n]*)?\]\]/g;
// `[label](target "title")`, but not an image (`![alt](src)`).
const MDREF = /(?<!!)\[[^\]\n]*\]\(([^)\s]+?)(?:\s+"[^"]*")?\)/g;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Every `[[wiki]]` link and relative markdown link in prose, with its heading anchor.
 * Web links, `mailto:`, in-page `#anchors` and images are not references to another
 * document and are skipped. A markdown target is reduced to its last path segment
 * without `.md`, so `../notes/Storage.md#Design` names `Storage`, anchor `Design`.
 */
export function extractRefs(text: string): Ref[] {
  const out: Ref[] = [];
  const seen = new Set<string>();
  const add = (r: Ref) => {
    const key = `${r.via}|${r.target.toLowerCase()}|${(r.anchor ?? '').toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };
  const prose = stripCode(text);
  for (const m of prose.matchAll(WIKIREF)) {
    const target = (m[1] ?? '').trim();
    const anchor = (m[2] ?? '').trim();
    if (target) add({ target, ...(anchor ? { anchor } : {}), via: 'wiki' });
  }
  for (const m of prose.matchAll(MDREF)) {
    const raw = (m[1] ?? '').trim().replace(/^<|>$/g, '');
    if (!raw || raw.startsWith('#') || SCHEME.test(raw)) continue;
    const hashAt = raw.indexOf('#');
    const path = hashAt < 0 ? raw : raw.slice(0, hashAt);
    const hash = hashAt < 0 ? '' : raw.slice(hashAt + 1);
    const last = decode(path).replace(/\?.*$/, '').replace(/\/+$/, '').split('/').pop() ?? '';
    const target = last.replace(/\.(md|markdown)$/i, '').trim();
    const anchor = decode(hash).trim();
    if (target) add({ target, ...(anchor ? { anchor } : {}), via: 'md' });
  }
  return out;
}

/** Key two titles are compared by: case and surrounding space do not matter. */
export function titleKey(title: string): string {
  return title.normalize('NFKC').trim().toLowerCase();
}

/**
 * Display title: the first `# heading`, else the stored title, else the first
 * non-empty line, capped. Never empty.
 */
export function titleOf(content: string, stored?: unknown): string {
  const heading = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(stripCode(content));
  if (heading?.[1]) return heading[1].trim().slice(0, 120);
  if (typeof stored === 'string' && stored.trim()) return stored.trim().slice(0, 120);
  const first = content.split('\n').find((l) => l.trim());
  return first ? first.trim().slice(0, 120) : 'Untitled';
}

/** Normalise a user-supplied folder path: `a//b/` → `a/b`; empty, `.` and `..` segments dropped. */
export function normalizeFolder(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/')
    .slice(0, 200);
}
