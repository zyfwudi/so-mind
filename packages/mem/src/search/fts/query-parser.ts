import type { SynonymRegistry } from './synonyms.js';
import { porterStem, tokenize, type TokenizerOptions } from './tokenizer.js';

export interface ParsedQuery {
  match: string;
  terms: string[];
  empty: boolean;
}

interface RawClause {
  negate: boolean;
  field?: string;
  body: string;
  raw: string;
}

const QUERY_TOKEN_RE =
  /\s*(?:(-)\s*)?(?:([A-Za-z_][\w]*)\s*:\s*)?(?:"([^"]*)"|([^\s"]+))/y;

function lex(input: string): RawClause[] {
  const out: RawClause[] = [];
  const re = QUERY_TOKEN_RE;
  re.lastIndex = 0;
  while (re.lastIndex < input.length) {
    const m = re.exec(input);
    if (!m) {
      re.lastIndex += 1;
      continue;
    }
    const [, neg, field, phrase, term] = m;
    const body = phrase ?? term ?? '';
    if (!body) continue;
    out.push({
      negate: Boolean(neg),
      field,
      body,
      raw: phrase ? `"${phrase}"` : body,
    });
  }
  return out;
}

function escapeFtsToken(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

function buildTermExpr(
  raw: string,
  isPhrase: boolean,
  synonyms?: SynonymRegistry,
  tokenizer?: TokenizerOptions,
  defaultOp: 'AND' | 'OR' = 'AND',
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hasPrefix = !isPhrase && trimmed.endsWith('*') && trimmed.length > 1;
  const text = hasPrefix ? trimmed.slice(0, -1) : trimmed;

  if (hasPrefix) {
    const tokens = tokenize(text, { ...tokenizer, stem: false });
    if (tokens.length === 0) return null;
    const parts = tokens.map((t, idx) => {
      const isLast = idx === tokens.length - 1;
      return isLast ? `${escapeFtsToken(t.text)} *` : escapeFtsToken(t.text);
    });
    return parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`;
  }

  const tokens = tokenize(text, tokenizer);
  if (tokens.length === 0) return null;

  if (tokens.length > 1) {
    // A quoted phrase is always adjacency-matched. A bare multi-token clause —
    // e.g. a space-less CJK run like "南京市长江大桥连接哪里" — is a single lex
    // clause, so `defaultOp` (which only separates space-delimited clauses)
    // never reaches its inner tokens. Honor the same intent here: under `OR`
    // (the natural-language recall path) combine the tokens as bag-of-words so
    // recall doesn't require the whole run to be contiguous; under `AND`
    // (precision default) keep the phrase.
    if (!isPhrase && defaultOp === 'OR') {
      const parts = tokens.map((t) => escapeFtsToken(t.text));
      return `(${parts.join(' OR ')})`;
    }
    const phraseBody = tokens.map((t) => t.text).join(' ');
    return escapeFtsToken(phraseBody);
  }

  const tok = tokens[0];
  // A quoted single-token phrase is literal — never synonym-expand it.
  if (!isPhrase && synonyms?.has(tok.raw)) {
    const expanded = synonyms.expand(tok.raw).map((s) => escapeFtsToken(porterStem(s)));
    const unique = Array.from(new Set(expanded));
    return unique.length === 1 ? unique[0] : `(${unique.join(' OR ')})`;
  }
  return escapeFtsToken(tok.text);
}

export interface ParseOptions {
  synonyms?: SynonymRegistry;
  defaultOp?: 'AND' | 'OR';
  tokenizer?: TokenizerOptions;
}

export function parseQuery(input: string, opts: ParseOptions = {}): ParsedQuery {
  const trimmed = input.trim();
  if (!trimmed) return { match: '', terms: [], empty: true };

  const clauses = lex(trimmed);
  if (clauses.length === 0) return { match: '', terms: [], empty: true };

  const positive: string[] = [];
  const negative: string[] = [];
  const terms: string[] = [];
  let pendingOp: 'AND' | 'OR' = opts.defaultOp ?? 'AND';
  const orFlags: boolean[] = [];

  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i];
    const upper = c.body.toUpperCase();
    if (!c.negate && !c.field && (upper === 'OR' || upper === 'AND')) {
      pendingOp = upper as 'AND' | 'OR';
      continue;
    }
    const isPhrase = c.raw.startsWith('"');
    const expr = buildTermExpr(
      c.body,
      isPhrase,
      opts.synonyms,
      opts.tokenizer,
      opts.defaultOp ?? 'AND',
    );
    if (!expr) {
      pendingOp = opts.defaultOp ?? 'AND';
      continue;
    }
    const final = c.field ? `${c.field}:${expr}` : expr;
    if (c.negate) {
      negative.push(final);
    } else {
      positive.push(final);
      orFlags.push(pendingOp === 'OR' && positive.length > 1);
      terms.push(c.body);
    }
    pendingOp = opts.defaultOp ?? 'AND';
  }

  if (positive.length === 0) {
    return { match: '', terms, empty: true };
  }

  let posExpr = positive[0];
  for (let i = 1; i < positive.length; i++) {
    posExpr = `${posExpr} ${orFlags[i] ? 'OR' : 'AND'} ${positive[i]}`;
  }

  let match = positive.length > 1 ? `(${posExpr})` : posExpr;
  if (negative.length > 0) {
    const negExpr = negative.length === 1 ? negative[0] : `(${negative.join(' OR ')})`;
    match = `${match} NOT ${negExpr}`;
  }
  return { match, terms, empty: false };
}
