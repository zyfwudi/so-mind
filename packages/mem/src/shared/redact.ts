export const REDACTED = '[REDACTED]';

export interface RedactionHit {
  kind: string;
  count: number;
}
export interface RedactResult {
  text: string;
  redactions: RedactionHit[];
}

export interface RedactOptions {
  extraPatterns?: Array<{ kind: string; pattern: RegExp }>;
}

const BUILTIN_RULES: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'private-block', pattern: /<private>[\s\S]*?<\/private>/gi },
  { kind: 'aws-akid', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'github-pat', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  {
    kind: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  },
  { kind: 'bearer', pattern: /\b(bearer\s+)[A-Za-z0-9._-]{16,}/gi },
  {
    kind: 'secret-assignment',
    pattern:
      /\b(?:api[_-]?key|secret|token|password|passwd|access[_-]?key)\b\s*[:=]\s*["']?[A-Za-z0-9._\-/+]{12,}["']?/gi,
  },
];

export function redact(text: string, opts: RedactOptions = {}): RedactResult {
  const rules = opts.extraPatterns ? [...BUILTIN_RULES, ...opts.extraPatterns] : BUILTIN_RULES;
  const redactions: RedactionHit[] = [];
  let out = text;

  for (const { kind, pattern } of rules) {
    let count = 0;
    pattern.lastIndex = 0;
    out = out.replace(pattern, (...args) => {
      count += 1;
      if (kind === 'bearer') {
        const prefix = args[1] as string;
        return `${prefix}${REDACTED}`;
      }
      return REDACTED;
    });
    if (count > 0) redactions.push({ kind, count });
  }

  return { text: out, redactions };
}
