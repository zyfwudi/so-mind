/**
 * Format-agnostic helpers shared by both protocol modules. All pure.
 */

/**
 * Split a concatenated SSE byte-stream (decoded to string) into individual
 * `data:` payload strings, in order. Handles multi-line frames and the
 * `[DONE]` sentinel (dropped). Blank lines and non-data lines are ignored.
 */
export function parseSseDataLines(raw: string): string[] {
  const out: string[] = [];
  let data: string[] = [];
  function flush(): void {
    const payload = data.join('\n').trim();
    if (payload && payload !== '[DONE]') out.push(payload);
    data = [];
  }
  for (const line of raw.split(/\r\n|\n|\r/)) {
    if (line === '') { flush(); continue; }
    if (!line.startsWith('data:')) continue;
    const value = line.slice('data:'.length);
    data.push(value.startsWith(' ') ? value.slice(1) : value);
  }
  flush();
  return out;
}

/**
 * Synthesize a memory from one turn: the user's question and the assistant's
 * reply, as a compact two-line block. Returns null when the reply is empty —
 * a question with no answer isn't worth remembering. The facade's redact +
 * dedup run downstream, so this stays a pure string builder.
 */
export function synthesizeCapture(userText: string, assistantText: string): string | null {
  const reply = assistantText.trim();
  if (!reply) return null;
  const question = userText.trim();
  const parts: string[] = [];
  if (question) parts.push(`Q: ${question}`);
  parts.push(`A: ${reply}`);
  return parts.join('\n');
}
