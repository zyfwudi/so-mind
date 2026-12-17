/** Pull the JSON out of a model reply, tolerating ```json fences and prose around it. */
function jsonSlice(reply: string, open: '[' | '{', close: ']' | '}'): string {
  const trimmed = reply.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : trimmed;
  const start = body.indexOf(open);
  const end = body.lastIndexOf(close);
  return start >= 0 && end > start ? body.slice(start, end + 1) : body;
}

/** Throws on malformed JSON; callers decide how to degrade. */
export function parseJsonArray(reply: string): unknown[] {
  const parsed = JSON.parse(jsonSlice(reply, '[', ']'));
  return Array.isArray(parsed) ? parsed : [];
}

/**
 * A fact reply: the object the prompt asks for, or a bare array of facts when the model leaves
 * the wrapper out. Either way the facts are not lost; a bare array simply has no summary.
 */
export function parseFactReply(reply: string): Record<string, unknown> {
  const text = reply.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? (fenced[1] ?? '').trim() : text;
  const obj = body.indexOf('{');
  const arr = body.indexOf('[');
  // Whichever opens first is the outer value; a `[` inside an object belongs to its facts.
  return arr >= 0 && (obj < 0 || arr < obj)
    ? { facts: parseJsonArray(reply) }
    : parseJsonObject(reply);
}

export function parseJsonObject(reply: string): Record<string, unknown> {
  const parsed = JSON.parse(jsonSlice(reply, '{', '}'));
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}
