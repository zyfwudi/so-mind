import type { DocumentInput, DocumentInterface } from '../types.js';

export class Document<M extends Record<string, unknown> = Record<string, unknown>>
  implements DocumentInterface<M>
{
  id?: string;
  pageContent: string;
  metadata: M;
  embedContent?: string;

  constructor(fields: DocumentInput<M>) {
    this.pageContent = String(fields.pageContent ?? '');
    this.metadata = (fields.metadata ?? ({} as M)) as M;
    if (fields.id !== undefined) this.id = fields.id;
    if (fields.embedContent !== undefined) this.embedContent = fields.embedContent;
  }

  static from<M extends Record<string, unknown> = Record<string, unknown>>(
    input: DocumentInput<M> | DocumentInterface<M>,
  ): Document<M> {
    if (input instanceof Document) return input as Document<M>;
    return new Document<M>(input as DocumentInput<M>);
  }
}

export function isDocument(x: unknown): x is DocumentInterface {
  return (
    typeof x === 'object' &&
    x !== null &&
    'pageContent' in x &&
    typeof (x as { pageContent: unknown }).pageContent === 'string'
  );
}
