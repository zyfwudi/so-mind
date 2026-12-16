/**
 * Bump whenever `DEFAULT_STOPWORDS` changes: FTS indexes persist it in their
 * tokenizer fingerprint and re-tokenize stored docs on mismatch.
 */
export const DEFAULT_STOPWORDS_VERSION = 2;

const DEFAULT_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'if',
  'then',
  'else',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'with',
  'by',
  'from',
  'as',
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'i',
  'me',
  'my',
  'we',
  'us',
  'you',
  'your',
  'he',
  'she',
  'they',
  'them',
  'his',
  'her',
  'their',
  '的',
  '了',
  '和',
  '是',
  '在',
  '我',
  '有',
  '不',
  '人',
  '都',
  '一',
  '就',
  '也',
  '你',
  '他',
  '她',
  // CJK function words / interrogatives. Two-char entries also drop matching
  // bigrams; 3+-char entries only bite with a real segmenter (`segmentCJK`).
  // Negation (没有/不能/不是), time anchors (之前/现在/上次) and 问题/看 (看板)
  // are kept on purpose: they carry meaning in engineering memory.
  '它',
  '们',
  '吗',
  '呢',
  '吧',
  '啊',
  '把',
  '被',
  '与',
  '及',
  '或',
  '而',
  '着',
  '过',
  '地',
  '得',
  '给',
  '从',
  '对',
  '跟',
  '很',
  '太',
  '还',
  '再',
  '又',
  '才',
  '能',
  '会',
  '要',
  '帮',
  '想',
  '说',
  '用',
  '来',
  '去',
  '做',
  '我们',
  '你们',
  '他们',
  '她们',
  '它们',
  '咱们',
  '大家',
  '这个',
  '那个',
  '这些',
  '那些',
  '这样',
  '那样',
  '这么',
  '那么',
  '什么',
  '怎么',
  '怎样',
  '怎么样',
  '如何',
  '为什么',
  '哪里',
  '哪个',
  '哪些',
  '是不是',
  '有没有',
  '能不能',
  '可不可以',
  '一下',
  '一些',
  '一个',
  '知道',
  '帮忙',
  '就是',
  '还是',
  '但是',
  '而且',
  '因为',
  '所以',
  '如果',
  '的话',
  '可以',
  '已经',
  '然后',
]);

function isCJK(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2ffff)
  );
}

function isLatinWord(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0xc0 && code <= 0x024f)
  );
}

function isVowel(ch: string): boolean {
  return ch === 'a' || ch === 'e' || ch === 'i' || ch === 'o' || ch === 'u';
}

function isConsonant(word: string, i: number): boolean {
  const ch = word[i];
  if (isVowel(ch)) return false;
  if (ch === 'y') return i === 0 ? true : !isConsonant(word, i - 1);
  return true;
}

function measure(stem: string): number {
  let count = 0;
  let i = 0;
  while (i < stem.length && isConsonant(stem, i)) i++;
  while (i < stem.length) {
    while (i < stem.length && !isConsonant(stem, i)) i++;
    if (i >= stem.length) break;
    count++;
    while (i < stem.length && isConsonant(stem, i)) i++;
  }
  return count;
}

function hasVowel(stem: string): boolean {
  for (let i = 0; i < stem.length; i++) if (!isConsonant(stem, i)) return true;
  return false;
}

function endsDoubleConsonant(word: string): boolean {
  if (word.length < 2) return false;
  const a = word[word.length - 1];
  const b = word[word.length - 2];
  if (a !== b) return false;
  return isConsonant(word, word.length - 1);
}

function endsCVC(word: string): boolean {
  if (word.length < 3) return false;
  const n = word.length;
  const last = word[n - 1];
  return (
    isConsonant(word, n - 3) &&
    !isConsonant(word, n - 2) &&
    isConsonant(word, n - 1) &&
    last !== 'w' &&
    last !== 'x' &&
    last !== 'y'
  );
}

function replaceSuffix(word: string, suf: string, rep: string): string {
  return word.slice(0, word.length - suf.length) + rep;
}

export function porterStem(input: string): string {
  let w = input.toLowerCase();
  if (w.length <= 2) return w;

  // Step 1a
  if (w.endsWith('sses')) w = replaceSuffix(w, 'sses', 'ss');
  else if (w.endsWith('ies')) w = replaceSuffix(w, 'ies', 'i');
  else if (w.endsWith('ss')) {
    // no change
  } else if (w.endsWith('s')) w = w.slice(0, -1);

  // Step 1b
  let step1b2 = false;
  if (w.endsWith('eed')) {
    if (measure(w.slice(0, -3)) > 0) w = replaceSuffix(w, 'eed', 'ee');
  } else if (w.endsWith('ed') && hasVowel(w.slice(0, -2))) {
    w = w.slice(0, -2);
    step1b2 = true;
  } else if (w.endsWith('ing') && hasVowel(w.slice(0, -3))) {
    w = w.slice(0, -3);
    step1b2 = true;
  }
  if (step1b2) {
    if (w.endsWith('at') || w.endsWith('bl') || w.endsWith('iz')) w += 'e';
    else if (endsDoubleConsonant(w) && !'lsz'.includes(w[w.length - 1])) w = w.slice(0, -1);
    else if (measure(w) === 1 && endsCVC(w)) w += 'e';
  }

  // Step 1c
  if (w.endsWith('y') && hasVowel(w.slice(0, -1))) w = `${w.slice(0, -1)}i`;

  // Step 2
  const step2: Array<[string, string]> = [
    ['ational', 'ate'],
    ['tional', 'tion'],
    ['enci', 'ence'],
    ['anci', 'ance'],
    ['izer', 'ize'],
    ['abli', 'able'],
    ['alli', 'al'],
    ['entli', 'ent'],
    ['eli', 'e'],
    ['ousli', 'ous'],
    ['ization', 'ize'],
    ['ation', 'ate'],
    ['ator', 'ate'],
    ['alism', 'al'],
    ['iveness', 'ive'],
    ['fulness', 'ful'],
    ['ousness', 'ous'],
    ['aliti', 'al'],
    ['iviti', 'ive'],
    ['biliti', 'ble'],
  ];
  for (const [suf, rep] of step2) {
    if (w.endsWith(suf) && measure(w.slice(0, -suf.length)) > 0) {
      w = replaceSuffix(w, suf, rep);
      break;
    }
  }

  // Step 3
  const step3: Array<[string, string]> = [
    ['icate', 'ic'],
    ['ative', ''],
    ['alize', 'al'],
    ['iciti', 'ic'],
    ['ical', 'ic'],
    ['ful', ''],
    ['ness', ''],
  ];
  for (const [suf, rep] of step3) {
    if (w.endsWith(suf) && measure(w.slice(0, -suf.length)) > 0) {
      w = replaceSuffix(w, suf, rep);
      break;
    }
  }

  // Step 4
  const step4 = [
    'al',
    'ance',
    'ence',
    'er',
    'ic',
    'able',
    'ible',
    'ant',
    'ement',
    'ment',
    'ent',
    'ou',
    'ism',
    'ate',
    'iti',
    'ous',
    'ive',
    'ize',
  ];
  for (const suf of step4) {
    if (w.endsWith(suf) && measure(w.slice(0, -suf.length)) > 1) {
      w = w.slice(0, -suf.length);
      break;
    }
  }
  if (w.endsWith('ion') && measure(w.slice(0, -3)) > 1) {
    const prev = w[w.length - 4];
    if (prev === 's' || prev === 't') w = w.slice(0, -3);
  }

  // Step 5a
  if (w.endsWith('e')) {
    const stem = w.slice(0, -1);
    const m = measure(stem);
    if (m > 1 || (m === 1 && !endsCVC(stem))) w = stem;
  }
  // Step 5b
  if (measure(w) > 1 && endsDoubleConsonant(w) && w.endsWith('l')) w = w.slice(0, -1);

  return w;
}

export interface TokenizerOptions {
  stopwords?: Set<string>;
  stem?: boolean;
  bigramCJK?: boolean;
  /**
   * Inject a real CJK word segmenter (e.g. jieba). Receives one contiguous CJK
   * run, returns its words. When set it replaces the built-in bigram/unigram
   * split for CJK; Latin tokenization, Porter stemming and stopword filtering
   * always stay in the kernel. Keep the kernel zero-dependency: the segmenter
   * itself is supplied by an upper layer (optional peerDependency).
   */
  segmentCJK?: (run: string) => string[];
  /**
   * Query-side segmenter. Defaults to `segmentCJK`. Lets the index use a
   * fine-grained cut (whole word + sub-words, for recall) while the query uses
   * a precise cut — otherwise query sub-words (研究生 → 研究) re-introduce the
   * cross-boundary false matches that word segmentation exists to remove.
   */
  segmentCJKQuery?: (run: string) => string[];
  /**
   * Stable identity of the CJK segmentation (e.g. `'jieba@2:…'`). Persisted by
   * the FTS index so a store tokenized one way is rebuilt when opened another
   * way. Omit for the built-in bigram.
   */
  segmenterId?: string;
}

/** Tokenizer options as used on the query side (`segmentCJKQuery` wins). */
export function queryTokenizerOptions(opts: TokenizerOptions = {}): TokenizerOptions {
  return opts.segmentCJKQuery ? { ...opts, segmentCJK: opts.segmentCJKQuery } : opts;
}

export interface Token {
  text: string;
  raw: string;
}

export function tokenize(text: string, opts: TokenizerOptions = {}): Token[] {
  const stopwords = opts.stopwords ?? DEFAULT_STOPWORDS;
  const stem = opts.stem ?? true;
  const bigram = opts.bigramCJK ?? true;
  const segmentCJK = opts.segmentCJK;
  const out: Token[] = [];

  let i = 0;
  const s = text.normalize('NFC');
  while (i < s.length) {
    const code = s.codePointAt(i) ?? 0;

    if (isCJK(code)) {
      const start = i;
      while (i < s.length) {
        const c = s.codePointAt(i) ?? 0;
        if (!isCJK(c)) break;
        i += c > 0xffff ? 2 : 1;
      }
      const run = s.slice(start, i);
      if (segmentCJK) {
        for (const word of segmentCJK(run)) {
          if (word && !stopwords.has(word)) out.push({ text: word, raw: word });
        }
        continue;
      }
      const chars = Array.from(run);
      if (bigram && chars.length >= 2) {
        for (let k = 0; k < chars.length - 1; k++) {
          const bg = chars[k] + chars[k + 1];
          if (!stopwords.has(bg)) out.push({ text: bg, raw: bg });
        }
      } else {
        for (const ch of chars) {
          if (!stopwords.has(ch)) out.push({ text: ch, raw: ch });
        }
      }
      continue;
    }

    if (isLatinWord(code)) {
      const start = i;
      while (i < s.length) {
        const c = s.codePointAt(i) ?? 0;
        if (!isLatinWord(c)) break;
        i += c > 0xffff ? 2 : 1;
      }
      const raw = s.slice(start, i).toLowerCase();
      if (stopwords.has(raw)) continue;
      const norm = stem ? porterStem(raw) : raw;
      out.push({ text: norm, raw });
      continue;
    }

    i += code > 0xffff ? 2 : 1;
  }
  return out;
}

export function preprocessForIndex(text: string, opts?: TokenizerOptions): string {
  return tokenize(text, opts)
    .map((t) => t.text)
    .join(' ');
}

export { DEFAULT_STOPWORDS, isCJK };
