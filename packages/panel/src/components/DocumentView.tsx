import { useEffect, useRef, useState } from 'react';
import type { MemoryDocument } from '../api/types';
import { MarkdownView } from './MarkdownView';

const label = (path: string[], index: number) => path[path.length - 1] ?? `Part ${index + 1}`;

/**
 * An imported document, assembled from its chunks. The left rail lists the chunks
 * (nested by heading depth); picking one scrolls to it and marks it, so a recall hit
 * can be read in context.
 */
export function DocumentView(props: {
  doc: MemoryDocument;
  onOpenLink: (title: string) => void;
  resolved?: ReadonlySet<string>;
}) {
  const { doc } = props;
  const [active, setActive] = useState(doc.active);
  const body = useRef<HTMLDivElement>(null);

  // A different document (or a different entry point into it) restarts at its own chunk.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the document identity resets
  useEffect(() => {
    setActive(doc.active);
    jump(doc.active, 'auto');
  }, [doc.docId, doc.active]);

  function jump(index: number, behavior: ScrollBehavior = 'smooth') {
    body.current
      ?.querySelector<HTMLElement>(`[data-chunk="${index}"]`)
      ?.scrollIntoView({ behavior, block: 'start' });
  }

  function pick(index: number) {
    setActive(index);
    jump(index);
  }

  if (doc.chunks.length < 2) {
    return (
      <article className="preview">
        <MarkdownView
          source={doc.chunks[0]?.text ?? ''}
          resolved={props.resolved}
          onOpenLink={props.onOpenLink}
        />
      </article>
    );
  }

  return (
    <div className="docview">
      <nav className="chunk-nav" aria-label="Document chunks">
        <h3>
          Chunks <span className="count">{doc.chunks.length}</span>
        </h3>
        <ol>
          {doc.chunks.map((c) => (
            <li key={c.index}>
              <button
                type="button"
                className={c.index === active ? 'chunk-link on' : 'chunk-link'}
                style={{
                  paddingLeft: `calc(var(--row-pad) + ${Math.max(0, c.headingPath.length - 1)} * var(--space-3))`,
                }}
                aria-current={c.index === active ? 'location' : undefined}
                onClick={() => pick(c.index)}
              >
                <span className="chunk-no">{c.index + 1}</span>
                <span className="chunk-title">{label(c.headingPath, c.index)}</span>
              </button>
            </li>
          ))}
        </ol>
      </nav>
      <div className="docview-body" ref={body}>
        <article className="preview">
          {doc.chunks.map((c) => (
            <section
              key={c.index}
              data-chunk={c.index}
              className={c.index === active ? 'chunk on' : 'chunk'}
              aria-label={`Chunk ${c.index + 1} of ${doc.chunks.length}`}
            >
              <button type="button" className="chunk-tag" onClick={() => pick(c.index)}>
                {c.index + 1} / {doc.chunks.length}
                {c.headingPath.length > 0 ? ` · ${c.headingPath.join(' › ')}` : ''}
              </button>
              <MarkdownView
                source={c.text}
                resolved={props.resolved}
                onOpenLink={props.onOpenLink}
              />
            </section>
          ))}
        </article>
      </div>
    </div>
  );
}
