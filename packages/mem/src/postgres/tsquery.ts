/**
 * Translate the FTS5 MATCH expression produced by `parseQuery` into a Postgres
 * tsquery string (for `to_tsquery('simple', $1)`). Only the subset parseQuery
 * emits is handled: "phrase", "tok" *, AND / OR / NOT, parentheses, and
 * `field:` prefixes (dropped — fields are weight classes here, not columns).
 * Precedence matches FTS5: NOT > AND > OR.
 */
type Tok = { t: 'str'; v: string } | { t: 'op'; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '(' || c === ')' || c === '*') {
      out.push({ t: 'op', v: c });
      i++;
    } else if (c === '"') {
      let j = i + 1;
      let v = '';
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] !== '"') break;
          v += '"';
          j += 2;
        } else v += src[j++];
      }
      out.push({ t: 'str', v });
      i = j + 1;
    } else {
      let j = i;
      while (j < src.length && !/[\s()"*:]/.test(src[j])) j++;
      const word = src.slice(i, j);
      // `field:` prefix is dropped; a bare word is an operator keyword.
      if (src[j] !== ':' && word) out.push({ t: 'op', v: word.toUpperCase() });
      i = src[j] === ':' ? j + 1 : Math.max(j, i + 1);
    }
  }
  return out;
}

export function quoteLexeme(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

class Parser {
  private p = 0;
  constructor(private readonly toks: Tok[]) {}

  private peekOp(v: string): boolean {
    const t = this.toks[this.p];
    return t !== undefined && t.t === 'op' && t.v === v;
  }

  or(): string | null {
    const parts = [this.and()];
    while (this.peekOp('OR')) {
      this.p++;
      parts.push(this.and());
    }
    const live = parts.filter((x): x is string => x !== null);
    return live.length === 0 ? null : live.length === 1 ? live[0] : `(${live.join(' | ')})`;
  }

  private and(): string | null {
    const parts = [this.not()];
    while (this.peekOp('AND')) {
      this.p++;
      parts.push(this.not());
    }
    const live = parts.filter((x): x is string => x !== null);
    return live.length === 0 ? null : live.length === 1 ? live[0] : `(${live.join(' & ')})`;
  }

  private not(): string | null {
    let left = this.primary();
    while (this.peekOp('NOT')) {
      this.p++;
      const right = this.primary();
      if (right !== null) left = left === null ? `!(${right})` : `(${left} & !(${right}))`;
    }
    return left;
  }

  private primary(): string | null {
    const t = this.toks[this.p];
    if (!t) return null;
    if (t.t === 'op' && t.v === '(') {
      this.p++;
      const inner = this.or();
      if (this.peekOp(')')) this.p++;
      return inner;
    }
    if (t.t === 'str') {
      this.p++;
      const prefix = this.peekOp('*');
      if (prefix) this.p++;
      const words = t.v.split(/\s+/).filter(Boolean).map(quoteLexeme);
      if (words.length === 0) return null;
      if (prefix) words[words.length - 1] += ':*';
      return words.length === 1 ? words[0] : `(${words.join(' <-> ')})`;
    }
    this.p++; // stray operator — skip so the parse always terminates
    return null;
  }
}

export function matchToTsquery(match: string): string | null {
  return new Parser(lex(match)).or();
}

/** Graph node-name search: OR of prefix terms (1-char terms stay exact). */
export function nodePrefixTsquery(query: string): string | null {
  const terms = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((t) => (t.length >= 2 ? `${quoteLexeme(t)}:*` : quoteLexeme(t)));
  return terms.length === 0 ? null : terms.join(' | ');
}
