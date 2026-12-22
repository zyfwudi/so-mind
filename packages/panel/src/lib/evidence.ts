/**
 * Turn the text of one piece of conversation evidence (L0) into a structured view.
 *
 * Three shapes are written by the shells, none of them markdown:
 *   - a tool call from the Claude Code hook:  `[Edit]\ninput: {…}\noutput: ok`
 *   - a question and answer from the proxy:   `Q: …\nA: …`
 *   - a transcript of `[role] …` turns
 * Anything else is plain text. Pure, so it is tested without a DOM.
 */

export type Evidence =
  | { kind: 'tool'; tool: string; input?: string; output?: string; inputJson?: unknown }
  | { kind: 'qa'; question?: string; answer: string }
  | { kind: 'turns'; turns: Array<{ role: string; text: string }> }
  | { kind: 'text'; text: string };

const TOOL_HEAD = /^\[([^\]\n]{1,64})\]\s*\n/;
const TURN_START = /^\[(user|assistant|system|tool|human|ai)\]\s/i;

export function parseEvidence(raw: string): Evidence {
  const text = raw.replace(/\r\n/g, '\n').trim();

  const turns = parseTurns(text);
  if (turns) return { kind: 'turns', turns };

  const tool = TOOL_HEAD.exec(`${text}\n`);
  if (tool && /(^|\n)(input|output): /.test(text)) return parseTool(tool[1] as string, text);

  const qa = /^(?:Q: ([\s\S]*?)\n)?A: ([\s\S]*)$/.exec(text);
  if (qa && (qa[1] !== undefined || text.startsWith('A: '))) {
    return {
      kind: 'qa',
      ...(qa[1] ? { question: qa[1].trim() } : {}),
      answer: (qa[2] ?? '').trim(),
    };
  }
  return { kind: 'text', text };
}

function parseTool(tool: string, text: string): Evidence {
  const body = text.slice(text.indexOf('\n') + 1);
  // `output:` may itself contain newlines, so split at the first `\noutput: ` rather than per line.
  const outAt = body.search(/(^|\n)output: /);
  const inPart = outAt < 0 ? body : body.slice(0, outAt);
  const outPart = outAt < 0 ? '' : body.slice(outAt).replace(/^\n?output: /, '');
  const input = inPart.replace(/^input: /, '').trim();
  const output = outPart.trim();
  let inputJson: unknown;
  if (input.startsWith('{') || input.startsWith('[')) {
    try {
      inputJson = JSON.parse(input);
    } catch {
      /* keep the raw string */
    }
  }
  return {
    kind: 'tool',
    tool,
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
    ...(inputJson !== undefined ? { inputJson } : {}),
  };
}

function parseTurns(text: string): Array<{ role: string; text: string }> | undefined {
  if (!TURN_START.test(text)) return undefined;
  const turns: Array<{ role: string; text: string }> = [];
  for (const line of text.split('\n')) {
    const m = TURN_START.exec(line);
    if (m) turns.push({ role: (m[1] as string).toLowerCase(), text: line.slice(m[0].length) });
    else if (turns.length > 0) (turns[turns.length - 1] as { text: string }).text += `\n${line}`;
  }
  return turns.map((t) => ({ ...t, text: t.text.trim() }));
}

/**
 * Records captured before the tool line moved ahead of the reply end with
 * `[assistant]` then `[tool]` after the prompt. What was done happened before what
 * was said about it, so show that pair the other way round. Only that exact shape is
 * touched: a transcript with real back-and-forth between assistant and tool keeps
 * its order.
 */
export function inHappenedOrder(
  turns: Array<{ role: string; text: string }>,
): Array<{ role: string; text: string }> {
  const out = [...turns];
  for (let i = 0; i + 1 < out.length; i++) {
    const [a, b, next] = [out[i], out[i + 1], out[i + 2]];
    const startsRun = i === 0 || out[i - 1]?.role === 'user';
    if (
      startsRun &&
      a?.role === 'assistant' &&
      b?.role === 'tool' &&
      (next === undefined || next.role === 'user')
    ) {
      out[i] = b;
      out[i + 1] = a;
    }
  }
  return out;
}

/** A heading for any memory: evidence-shaped text is summarised, anything else keeps its own title. */
export function memoryHeading(content: string, title: string): string {
  const bare = content.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '');
  const ev = parseEvidence(bare);
  return ev.kind === 'text' ? title : evidenceSummary(ev);
}

/** One line for a list row: what the evidence is, not its first characters. */
export function evidenceSummary(e: Evidence): string {
  switch (e.kind) {
    case 'tool': {
      const j = e.inputJson as Record<string, unknown> | undefined;
      const target =
        j && (j.file_path ?? j.path ?? j.command ?? j.pattern ?? j.url ?? j.description);
      return typeof target === 'string' ? `${e.tool} · ${target}` : e.tool;
    }
    case 'qa':
      return (e.question ?? e.answer).replace(/^[QA]:\s*/, '');
    case 'turns':
      return e.turns[0]?.text ?? '';
    case 'text':
      return e.text;
  }
}
