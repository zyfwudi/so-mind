import {
  type CompletionContext,
  type CompletionResult,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  closeCompletion,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorState, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  keymap,
  placeholder,
} from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { useEffect, useRef } from 'react';

/**
 * Document-style highlighting: headings grow, markup characters recede, links and
 * inline code stay legible. Every colour is a CSS variable, so the editor follows
 * the light/dark toggle without a rebuild.
 */
const highlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.9em', fontWeight: '700', lineHeight: '1.25' },
  { tag: t.heading2, fontSize: '1.45em', fontWeight: '650' },
  { tag: t.heading3, fontSize: '1.2em', fontWeight: '650' },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: '650' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--fg-muted)' },
  {
    tag: [t.link, t.url],
    color: 'var(--fg)',
    textDecoration: 'underline',
    textUnderlineOffset: '3px',
  },
  {
    tag: t.monospace,
    fontFamily: 'var(--font-mono)',
    fontSize: '0.9em',
    color: 'var(--fg-muted)',
  },
  { tag: t.quote, color: 'var(--fg-muted)' },
  { tag: [t.processingInstruction, t.contentSeparator, t.meta], color: 'var(--fg-faint)' },
]);

/**
 * `[[` opens a list of existing titles; picking one writes `[[Title]]`. A title that
 * matches nothing can still be typed: it stays a missing node in the graph until a
 * note with that title exists.
 */
function wikilinkCompletion(titles: () => readonly string[]) {
  return (context: CompletionContext): CompletionResult | null => {
    const open = context.matchBefore(/\[\[[^\]\n|#]*/);
    if (!open || (open.from === open.to && !context.explicit)) return null;
    const typed = open.text.slice(2).toLowerCase();
    return {
      from: open.from + 2,
      filter: false,
      options: titles()
        .filter((t) => t.toLowerCase().includes(typed))
        .slice(0, 30)
        .map((label) => ({
          label,
          type: 'link',
          apply: (view: EditorView, _c: unknown, from: number, to: number) => {
            // closeBrackets already put `]]` after the cursor: swallow it and write our own,
            // so the link ends up closed exactly once and the cursor lands after it.
            const closed = view.state.doc.sliceString(to, to + 2) === ']]';
            view.dispatch({
              changes: { from, to: closed ? to + 2 : to, insert: `${label}]]` },
              selection: { anchor: from + label.length + 2 },
            });
            closeCompletion(view);
          },
        })),
    };
  };
}

const codeLine = Decoration.line({ class: 'cm-codeblock' });

/** Marks every line of a fenced code block (fences included) so CSS can shade it. */
function codeBlockLines(view: EditorView): DecorationSet {
  const out = new RangeSetBuilder<Decoration>();
  let inFence = false;
  for (let n = 1; n <= view.state.doc.lines; n++) {
    const line = view.state.doc.line(n);
    const isFence = /^\s*(```|~~~)/.test(line.text);
    if (isFence || inFence) out.add(line.from, line.from, codeLine);
    if (isFence) inFence = !inFence;
  }
  return out.finish();
}

const codeBlocks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = codeBlockLines(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged) this.decorations = codeBlockLines(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--fg)', backgroundColor: 'transparent' },
  '.cm-scroller': {
    fontFamily: 'var(--font-sans)',
    fontSize: '15.5px',
    lineHeight: '1.75',
    overflow: 'auto',
  },
  // The document column: centred, readable measure, generous top and bottom room.
  '.cm-content': {
    maxWidth: 'var(--doc-width)',
    margin: '0 auto',
    padding: '48px 32px 160px',
    caretColor: 'var(--accent-fg)',
  },
  '.cm-line': { padding: '0' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor': { borderLeftColor: 'var(--accent-fg)', borderLeftWidth: '2px' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--accent-soft)',
  },
  '.cm-placeholder': { color: 'var(--fg-faint)' },
});

/** CodeMirror 6 markdown editor. `onSave` fires on Cmd/Ctrl+S. */
export function Editor(props: {
  /** Read once per `docKey`; edits flow out through `onChange`. */
  value: string;
  docKey: string;
  readOnly?: boolean;
  /** Titles offered after `[[`. Read on each keystroke, so a changing list needs no rebuild. */
  linkTitles?: readonly string[];
  onChange: (value: string) => void;
  onSave: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>();
  // Latest callbacks without rebuilding the editor on every render.
  const cb = useRef(props);
  cb.current = props;

  // biome-ignore lint/correctness/useExhaustiveDependencies: rebuilt only per document
  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: cb.current.value,
        extensions: [
          history(),
          closeBrackets(),
          autocompletion({
            override: [wikilinkCompletion(() => cb.current.linkTitles ?? [])],
            icons: false,
            defaultKeymap: false,
            tooltipClass: () => 'wikilink-tip',
          }),
          markdown(),
          syntaxHighlighting(highlight),
          codeBlocks,
          EditorView.lineWrapping,
          placeholder('Write markdown. Use [[Title]] to link and #tag to tag.'),
          EditorState.readOnly.of(!!cb.current.readOnly),
          EditorView.editable.of(!cb.current.readOnly),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                cb.current.onSave();
                return true;
              },
            },
            // Before the default keymap: Enter and the arrows must reach the open popup first.
            ...completionKeymap,
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) cb.current.onChange(u.state.doc.toString());
          }),
          theme,
        ],
      }),
    });
    view.current = v;
    return () => v.destroy();
  }, [props.docKey, props.readOnly]);

  return <div className="editor-host" ref={host} />;
}
