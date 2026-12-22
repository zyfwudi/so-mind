/**
 * OpenAI-compatible protocol: `POST /v1/chat/completions`. Pure functions only.
 * Covers the shapes most self-built agents emit (LangChain, raw SDKs, etc.):
 * `messages: [{ role, content }]` where `content` is a string or an array of
 * `{ type: 'text', text }` parts.
 */
import type { InjectionPlan, Protocol, RequestBody } from './types.js';
import { parseSseDataLines, synthesizeCapture } from './shared.js';

interface ChatMessage {
  role: string;
  content?: unknown;
  [k: string]: unknown;
}

/** Flatten OpenAI `content` (string | text-parts array) to plain text. */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          const t = (part as { text?: unknown }).text;
          return typeof t === 'string' ? t : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function messages(body: RequestBody): ChatMessage[] {
  const m = (body as { messages?: unknown }).messages;
  return Array.isArray(m) ? (m as ChatMessage[]) : [];
}

function extractQuery(body: RequestBody): string {
  const msgs = messages(body);
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') return contentToText(msgs[i].content).trim();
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
function lastUserIndex(msgs: ChatMessage[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') return i;
  }
  return -1;
}

function injectContext(body: RequestBody, plan: InjectionPlan): RequestBody {
  const { stablePrefix, dynamicContext } = plan;
  if (!stablePrefix && !dynamicContext) return body;
  let msgs = messages(body);

  // Stable prefix → merge into the system message (additive, ahead of the
  // caller's own). Cross-turn invariant, so it stays KV-cache-hot.
  if (stablePrefix) {
    const firstIsSystem = msgs.length > 0 && msgs[0]?.role === 'system';
    if (firstIsSystem) {
      const existing = contentToText(msgs[0].content);
      const merged: ChatMessage = {
        ...msgs[0],
        content: existing ? `${stablePrefix}\n\n${existing}` : stablePrefix,
      };
      msgs = [merged, ...msgs.slice(1)];
    } else {
      msgs = [{ role: 'system', content: stablePrefix }, ...msgs];
    }
  }

  // Dynamic recall → a system message placed just before the last user turn.
  // Kept OUT of the prefix so per-turn changes never bust the upstream cache.
  if (dynamicContext) {
    const lastUser = lastUserIndex(msgs);
    const dyn: ChatMessage = { role: 'system', content: dynamicContext };
    if (lastUser === -1) {
      msgs = [...msgs, dyn];
    } else {
      msgs = [...msgs.slice(0, lastUser), dyn, ...msgs.slice(lastUser)];
    }
  }

  return { ...body, messages: msgs };
}

function extractResponseText(responseBody: unknown): string {
  const choices = (responseBody as { choices?: unknown })?.choices;
  if (!Array.isArray(choices)) return '';
  return choices
    .map((c) => {
      const msg = (c as { message?: { content?: unknown } })?.message;
      return msg ? contentToText(msg.content) : '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function aggregateStream(sseChunks: string[]): string {
  const raw = sseChunks.join('');
  let text = '';
  for (const payload of parseSseDataLines(raw)) {
    try {
      const obj = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: unknown } }> };
      for (const ch of obj.choices ?? []) {
        const delta = ch.delta?.content;
        if (typeof delta === 'string') text += delta;
      }
    } catch {
      // Ignore malformed frames — capture is best-effort.
    }
  }
  return text.trim();
}

function extractCaptureText(body: RequestBody, assistantText: string): string | null {
  return synthesizeCapture(extractQuery(body), assistantText);
}

export const openaiProtocol: Protocol = {
  path: '/v1/chat/completions',
  name: 'openai',
  extractQuery,
  extractLastAssistantText,
  injectContext,
  extractCaptureText,
  aggregateStream,
  extractResponseText,
};
