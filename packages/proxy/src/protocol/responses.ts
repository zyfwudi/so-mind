/** Native OpenAI Responses protocol. Never translate typed items to Chat Completions. */
import type { Protocol, RequestBody, InjectionPlan } from './types.js';
import { parseSseDataLines, synthesizeCapture } from './shared.js';

type Item = Record<string, unknown>;
function object(value: unknown): Item | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Item : undefined;
}
function items(value: unknown): Item[] {
  return Array.isArray(value) ? value.map(object).filter((v): v is Item => !!v) : [];
}
function message(item: Item, role: string): boolean {
  return (item.type === undefined || item.type === 'message') && item.role === role;
}
function text(content: unknown, kind: 'input_text' | 'output_text'): string {
  if (typeof content === 'string') return content;
  return items(content).filter(p => p.type === kind && typeof p.text === 'string')
    .map(p => p.text as string).join('\n');
}
function lastText(body: RequestBody, role: 'user' | 'assistant'): string {
  if (role === 'user' && typeof body.input === 'string') return body.input.trim();
  const list = items(body.input);
  for (let i = list.length - 1; i >= 0; i--) {
    if (message(list[i], role)) {
      const result = text(list[i].content, role === 'user' ? 'input_text' : 'output_text').trim();
      if (result) return result;
    }
  }
  return '';
}
/** Opaque server-managed history cannot be safely rewritten without duplicating memory. */
export function isStatefulResponses(body: RequestBody): boolean {
  return body.previous_response_id != null || body.conversation != null;
}
function injectContext(body: RequestBody, plan: InjectionPlan): RequestBody {
  if (isStatefulResponses(body) || (!plan.stablePrefix && !plan.dynamicContext)) return body;
  const input = typeof body.input === 'string'
    ? [{ role: 'user', content: body.input }]
    : Array.isArray(body.input) ? body.input : undefined;
  if (!input) return body;
  // Keep caller instructions intact. Insert durable context once before the input
  // history; dynamic recall sits immediately before the latest real user item.
  // Preserve all reasoning, function calls, outputs, image parts, IDs and order.
  const developer = (content: string) => ({
    type: 'message', role: 'developer', content: [{ type: 'input_text', text: content }],
  });
  let index = -1;
  for (let i = input.length - 1; i >= 0; i--) {
    const item = object(input[i]);
    if (item && message(item, 'user')) { index = i; break; }
  }
  const next = [...input];
  if (plan.dynamicContext && index >= 0) next.splice(index, 0, developer(plan.dynamicContext));
  if (plan.stablePrefix) next.unshift(developer(plan.stablePrefix));
  return { ...body, input: next };
}

/** Only completed, final assistant text; no reasoning, tool calls or commentary. */
function finalText(value: unknown): string {
  const response = object(value);
  if (!response || response.status !== 'completed' || !Array.isArray(response.output)) return '';
  const output = items(response.output);
  // A call needing a tool result is an intermediate turn, not a completed answer.
  if (output.some(i => typeof i.type === 'string' &&
    (i.type === 'function_call' || i.type === 'custom_tool_call' ||
      i.type === 'computer_call' || i.type === 'local_shell_call' ||
      i.type === 'shell_call' || i.type === 'apply_patch_call' ||
      i.type === 'mcp_approval_request'))) return '';
  return output.filter(i => message(i, 'assistant') && i.phase !== 'commentary' &&
    (i.status === undefined || i.status === 'completed'))
    .map(i => text(i.content, 'output_text')).filter(Boolean).join('\n').trim();
}

function aggregateStream(chunks: string[]): string {
  // Completion carries the authoritative response with all output items.
  // Using that, rather than concatenating deltas, avoids duplicate text and
  // never captures interrupted streams, refusals or tool arguments.
  let result = '';
  for (const payload of parseSseDataLines(chunks.join(''))) {
    try {
      const event = JSON.parse(payload);
      if (event.type === 'response.completed') result = finalText(event.response);
      if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') return '';
    } catch { /* capture is best effort; wire response remains unchanged */ }
  }
  return result;
}
export const responsesProtocol: Protocol = {
  path: '/v1/responses',
  name: 'responses',
  extractQuery: body => isStatefulResponses(body) ? '' : lastText(body, 'user'),
  extractLastAssistantText: body => isStatefulResponses(body) ? '' : lastText(body, 'assistant'),
  injectContext,
  extractCaptureText(body, assistantText) {
    const query = this.extractQuery(body);
    return query ? synthesizeCapture(query, assistantText) : null;
  },
  aggregateStream,
  extractResponseText: finalText,
};
