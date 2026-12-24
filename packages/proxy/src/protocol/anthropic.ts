/**
 * Anthropic Messages protocol: `POST /v1/messages`. Pure functions only.
 * Request shape: `{ system?: string | blocks, messages: [{ role, content }] }`
 * where message `content` is a string or an array of content blocks
 * (`{ type: 'text', text }`). Streaming uses `content_block_delta` events with
 * `text_delta`.
 */
import type { InjectionPlan, Protocol, RequestBody } from './types.js';
import { parseSseDataLines, synthesizeCapture } from './shared.js';

interface Message {
  role: string;
  content?: unknown;
  [k: string]: unknown;
}

/** Flatten Anthropic message `content` (string | block array) to plain text. */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
          const t = (block as { text?: unknown }).text;
          return typeof t === 'string' ? t : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function messages(body: RequestBody): Message[] {
  const m = (body as { messages?: unknown }).messages;
  return Array.isArray(m) ? (m as Message[]) : [];
}

function extractQuery(body: RequestBody): string {
  const msgs = messages(body);
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') {
      const text = contentToText(msgs[i].content).trim();
      if (text) return text;
    }
  }
  return '';
}

function extractLastAssistantText(body: RequestBody): string {
  const msgs = messages(body);
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'assistant') return contentToText(msgs[i].content).trim();
  }
  return '';
}

/** Index of the last `user` message, or -1 if there is none. */
function lastUserIndex(msgs: Message[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user' && contentToText(msgs[i].content).trim()) return i;
  }
  return -1;
}

/** Merge `stablePrefix` into the top-level `system` field (additive). */
function mergeSystem(body: RequestBody, stablePrefix: string): RequestBody {
  const system = (body as { system?: unknown }).system;
  if (typeof system === 'string') {
    return { ...body, system: system ? `${stablePrefix}\n\n${system}` : stablePrefix };
  }
  if (Array.isArray(system)) {
    // Prepend a text block ahead of the caller's own system blocks.
    return { ...body, system: [{ type: 'text', text: stablePrefix }, ...system] };
  }
  // No system yet → set a plain string one.
  return { ...body, system: stablePrefix };
}

/** Prepend `text` to a message's content, preserving string vs block-array shape. */
function prependToContent(content: unknown, text: string): unknown {
  if (Array.isArray(content)) {
    // Tool results must lead the next message, directly after their tool use.
    // Keep their order and add memory after them instead of before them.
    let i = 0;
    while (i < content.length && content[i]?.type === 'tool_result') i++;
    return [...content.slice(0, i), { type: 'text', text }, ...content.slice(i)];
  }
  const existing = typeof content === 'string' ? content : contentToText(content);
  return existing ? `${text}\n\n${existing}` : text;
}

function injectContext(body: RequestBody, plan: InjectionPlan): RequestBody {
  const { stablePrefix, dynamicContext } = plan;
  if (!stablePrefix && !dynamicContext) return body;

  // Stable prefix → the top-level system field (cross-turn invariant, so it
  // stays KV-cache-hot). Anthropic carries system out of `messages`.
  let next = stablePrefix ? mergeSystem(body, stablePrefix) : body;

  // Dynamic recall → folded into the LAST user turn's content, never into
  // `system` (a changing system prefix busts the cache) and never as a new
  // message (Anthropic requires strictly alternating user/assistant roles, so
  // an inserted user turn would collide with the real one). The last user turn
  // is already the per-turn-changing tail, so folding costs no extra cache.
  if (dynamicContext) {
    const msgs = messages(next);
    const lastUser = lastUserIndex(msgs);
    if (lastUser === -1) {
      return next;
    } else {
      const merged: Message = {
        ...msgs[lastUser],
        content: prependToContent(msgs[lastUser].content, dynamicContext),
      };
      next = {
        ...next,
        messages: [...msgs.slice(0, lastUser), merged, ...msgs.slice(lastUser + 1)],
      };
    }
  }

  return next;
}

function extractResponseText(responseBody: unknown): string {
  const response = responseBody as { content?: unknown; stop_reason?: string };
  if (response?.stop_reason && response.stop_reason !== 'end_turn' && response.stop_reason !== 'stop_sequence') return '';
  const content = response?.content;
  return contentToText(content).trim();
}

function aggregateStream(sseChunks: string[]): string {
  const raw = sseChunks.join('');
  let text = '';
  let stopped = false;
  let final = false;
  for (const payload of parseSseDataLines(raw)) {
    try {
      const obj = JSON.parse(payload) as {
        type?: string;
        delta?: { type?: string; text?: unknown; stop_reason?: string };
      };
      if (obj.type === 'error') return '';
      if (obj.type === 'message_delta') {
        final = obj.delta?.stop_reason === 'end_turn' || obj.delta?.stop_reason === 'stop_sequence';
      }
      if (obj.type === 'message_stop') stopped = true;
      if (obj.type === 'content_block_delta' && obj.delta?.type === 'text_delta') {
        if (typeof obj.delta.text === 'string') text += obj.delta.text;
      }
    } catch {
      // Ignore malformed frames — capture is best-effort.
    }
  }
  return stopped && final ? text.trim() : '';
}

function extractCaptureText(body: RequestBody, assistantText: string): string | null {
  const query = extractQuery(body);
  return query ? synthesizeCapture(query, assistantText) : null;
}

export const anthropicProtocol: Protocol = {
  path: '/v1/messages',
  name: 'anthropic',
  extractQuery,
  extractLastAssistantText,
  injectContext,
  extractCaptureText,
  aggregateStream,
  extractResponseText,
};
