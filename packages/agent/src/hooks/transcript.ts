/**
 * Read the latest conversation turn out of a Claude Code transcript (JSONL).
 *
 * A turn is everything after the last real user prompt. A "real" prompt is a user
 * row whose content is a string or holds a text block; a user row that carries only
 * `tool_result` blocks is the host handing a tool's output back, not the person
 * speaking.
 *
 * Within the turn every visible assistant message is kept, in the order it happened,
 * with one line per tool call between them. Thinking blocks and tool outputs are left
 * out on purpose: they are not part of the conversation, and an output can be
 * thousands of lines.
 *
 * Pure: it takes the file's text, so it is tested without a host or a disk.
 */

export type TurnStep = { kind: 'text'; text: string } | { kind: 'tool'; name: string; target?: string };

export interface LatestTurn {
  /** What the person said. Empty when the turn started from a non-text prompt. */
  user: string;
  /** What the assistant said and did, in order. */
  steps: TurnStep[];
}

interface Block {
  type?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}
interface Row {
  type?: string;
  isSidechain?: boolean;
  /** Host-written rows that carry context for the model, not words the person typed. */
  isMeta?: boolean;
  message?: { role?: string; content?: string | Block[] };
}

/** Prompts the host injects as user rows but the person did not write. */
const HOST_NOISE = /^\s*<(system-reminder|command-name|command-message|local-command-stdout|bash-input|bash-stdout)\b/;

/** `[Image: source: /path/6.png]`, the line the host writes next to a pasted image. */
const IMAGE_REF = /^\[Image: source: [^\]\n]+\]$/;

function hasImage(content: string | Block[] | undefined): boolean {
  return Array.isArray(content) && content.some((b) => b.type === 'image');
}

function userText(content: string | Block[] | undefined): string | undefined {
  if (typeof content === 'string') return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const texts = content.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => (b.text as string).trim());
  const joined = texts.filter(Boolean).join('\n').trim();
  return joined || undefined;
}

const TARGET_KEYS = ['file_path', 'path', 'command', 'pattern', 'url', 'description', 'query'] as const;
/** A tool line names its target on one line; a very long command is cut here. */
export const MAX_TOOL_TARGET_CHARS = 300;

function toolTarget(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const k of TARGET_KEYS) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) return oneLine(v, MAX_TOOL_TARGET_CHARS);
  }
  return undefined;
}

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function parseTranscript(text: string): Row[] {
  const rows: Row[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line) as Row;
      if (d && typeof d === 'object') rows.push(d);
    } catch {
      /* a half-written last line is normal while the host is still appending */
    }
  }
  return rows;
}

/** The latest turn, or undefined when the transcript has no person-written prompt yet. */
export function latestTurn(transcript: string): LatestTurn | undefined {
  // Sub-agent rows are another conversation; they must not leak into this one.
  const rows = parseTranscript(transcript).filter((r) => !r.isSidechain);

  let start = -1;
  let user = '';
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    // A meta row is the host's own note (an image's file path, a reminder), never the person's words.
    if (r?.type !== 'user' || r.isMeta) continue;
    const t = userText(r.message?.content);
    if (t && !HOST_NOISE.test(t)) {
      start = i;
      user = t;
      break;
    }
    // A prompt that is only a pasted image has no text of its own; it still starts the turn.
    if (!t && hasImage(r.message?.content)) {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;

  // The host keeps a pasted image's file path in the meta row(s) right after the prompt.
  // Carry them with the prompt so the picture can be found again.
  const refs: string[] = [];
  for (const r of rows.slice(start + 1)) {
    if (r.type !== 'user') break;
    const t = r.isMeta ? userText(r.message?.content) : undefined;
    if (!t) break;
    if (IMAGE_REF.test(t.trim())) refs.push(t.trim());
  }
  if (refs.length > 0) user = [user, ...refs].filter(Boolean).join('\n');

  const steps: TurnStep[] = [];
  for (const r of rows.slice(start + 1)) {
    if (r.type !== 'assistant' || !Array.isArray(r.message?.content)) continue;
    for (const b of r.message.content as Block[]) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        steps.push({ kind: 'text', text: b.text.trim() });
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        const target = toolTarget(b.input);
        steps.push({ kind: 'tool', name: b.name, ...(target ? { target } : {}) });
      }
    }
  }
  return { user, steps };
}

/** The last thing the assistant said this turn, or '' when it only used tools. */
export function finalReply(turn: LatestTurn): string {
  for (let i = turn.steps.length - 1; i >= 0; i--) {
    const s = turn.steps[i];
    if (s?.kind === 'text') return s.text;
  }
  return '';
}

/** Keep the head and the tail of a long text, so both the question it answers and its conclusion survive. */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = Math.max(0, max - 40);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return `${text.slice(0, head)}\n… [${text.length - head - tail} characters omitted] …\n${text.slice(text.length - tail)}`;
}

/**
 * Longest single message stored. Not a budget for the conversation: it only stops one
 * pasted file or log from filling the record. Ordinary messages are far below it.
 */
export const MAX_MESSAGE_CHARS = 60_000;

/**
 * Render a turn as the `[role] text` transcript the rest of the system already
 * understands (turn-aware splitting, the panel's chat view), in the order it happened:
 * the prompt, then each thing said and done. Consecutive tool calls share one `[tool]`
 * block. Returns undefined when there is nothing durable: no reply and no tool use.
 */
export function renderTurn(turn: LatestTurn): string | undefined {
  if (turn.steps.length === 0) return undefined;

  const parts: string[] = [];
  if (turn.user) parts.push(`[user] ${clipMiddle(turn.user, MAX_MESSAGE_CHARS)}`);

  let tools: string[] = [];
  const flush = () => {
    if (tools.length > 0) parts.push(`[tool] ${tools.join('\n')}`);
    tools = [];
  };
  for (const s of turn.steps) {
    if (s.kind === 'tool') {
      tools.push(s.target ? `${s.name} · ${s.target}` : s.name);
    } else {
      flush();
      parts.push(`[assistant] ${clipMiddle(s.text, MAX_MESSAGE_CHARS)}`);
    }
  }
  flush();
  return parts.join('\n');
}
