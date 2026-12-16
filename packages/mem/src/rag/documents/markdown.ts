import {
  type HeadingCrumb,
  type HeadingEntry,
  buildHeadingIndex,
  headersAt,
  headingPathAt,
} from './heading-path.js';
import {
  RecursiveCharacterTextSplitter,
  type RecursiveCharacterTextSplitterOptions,
} from './splitter.js';

const MARKDOWN_SEPARATORS = [
  '\n# ',
  '\n## ',
  '\n### ',
  '\n#### ',
  '\n##### ',
  '\n###### ',
  '\n---\n',
  '\n***\n',
  '\n```\n',
  '\n\n',
  '\n',
  ' ',
  '',
];

export class MarkdownTextSplitter extends RecursiveCharacterTextSplitter {
  // Cache the heading index for the text currently being split — splitDocuments
  // calls headingPathFor once per chunk against the same source.
  private headingCacheText?: string;
  private headingCacheIndex?: HeadingEntry[];

  constructor(opts: RecursiveCharacterTextSplitterOptions = {}) {
    super({ ...opts, separators: opts.separators ?? MARKDOWN_SEPARATORS, keepSeparator: true });
  }

  protected override headingPathFor(text: string, offset: number): string[] | undefined {
    return headingPathAt(this.index(text), offset);
  }

  protected override headersFor(text: string, offset: number): HeadingCrumb[] | undefined {
    return headersAt(this.index(text), offset);
  }

  private index(text: string): HeadingEntry[] {
    if (this.headingCacheText !== text) {
      this.headingCacheText = text;
      this.headingCacheIndex = buildHeadingIndex(text);
    }
    return this.headingCacheIndex ?? [];
  }
}
