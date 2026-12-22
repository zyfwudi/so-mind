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
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') continue;
    out.push(payload);
  }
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
