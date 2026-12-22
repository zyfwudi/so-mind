import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const WIKI = /\[\[([^[\]|#\n]+?)(?:#[^[\]|\n]*)?(?:\|([^[\]\n]*))?\]\]/g;
const SCHEME = 'wikilink:';

/**
 * `[[Title|alias]]` → a markdown link with a `wikilink:` target. Fenced and inline
 * code is skipped so a literal `[[x]]` in code stays text.
 */
export function withWikilinks(md: string): string {
  return md
    .split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(WIKI, (_m, target: string, alias?: string) => {
            const label = (alias?.trim() || target.trim()).replace(/[[\]]/g, '');
            return `[${label}](${SCHEME}${encodeURIComponent(target.trim())})`;
          }),
    )
    .join('');
}

/**
 * Markdown preview. react-markdown does not render raw HTML, so note content cannot
 * inject markup; only `wikilink:` and plain http(s) / mailto links are kept.
 */
export function MarkdownView(props: {
  source: string;
  onOpenLink: (title: string) => void;
  /** Titles that resolve to a note; others render as unresolved. */
  resolved?: ReadonlySet<string>;
}) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) =>
          url.startsWith(SCHEME) || /^(https?:|mailto:|#)/i.test(url) ? url : ''
        }
        components={{
          a({ href, children }): ReactNode {
            if (href?.startsWith(SCHEME)) {
              const title = decodeURIComponent(href.slice(SCHEME.length));
              const ok = props.resolved?.has(title.trim().toLowerCase()) ?? true;
              return (
                <a
                  href={href}
                  className={ok ? 'wikilink' : 'wikilink unresolved'}
                  onClick={(e) => {
                    e.preventDefault();
                    props.onOpenLink(title);
                  }}
                >
                  {children}
                </a>
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            );
          },
        }}
      >
        {withWikilinks(props.source)}
      </ReactMarkdown>
    </div>
  );
}
