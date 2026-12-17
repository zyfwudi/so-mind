/**
 * Chat LLM seam for the agent facade. Distinct from the kernel's `Embedder`:
 * embedding is a retrieval-quality concern and lives in the kernel; chat
 * distillation (episode / persona summaries, cross-session reflection) is an
 * agent-layer concern (CLAUDE.md: "内核永不见 LLM"), so this seam never enters
 * `@so-memory/mem`.
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * A minimal chat-completion client. Implemented by {@link OpenAIChatModel} for
 * the built-in OpenAI-compatible provider, but any object satisfying this shape
 * works — a shell with its own LLM (e.g. the Claude Code hook) can pass its own.
 */
export interface ChatModel {
  /** Provider label, for logging / explainability (e.g. `'openai'`). */
  readonly name: string;
  /** Model id in use (e.g. `'gpt-4o-mini'`). */
  readonly model: string;
  /**
   * Run one completion. Returns the assistant message text (never throws for a
   * merely-empty completion — returns `''`). Network / auth failures reject so
   * the caller's try/catch can degrade to the zero-LLM path.
   */
  complete(
    messages: ChatMessage[],
    opts?: {
      temperature?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      /**
       * Throw {@link ChatTruncatedError} when the reply stopped at the token limit, instead of
       * returning the cut-off text. For callers that parse the reply and cannot use half of it.
       */
      failOnTruncate?: boolean;
    },
  ): Promise<string>;
}

/** The reply stopped at `maxTokens`; the text is incomplete. Raising the limit can fix it. */
export class ChatTruncatedError extends Error {
  readonly maxTokens: number;
  constructor(maxTokens: number) {
    super(`chat reply was cut off at ${maxTokens} tokens`);
    this.name = 'ChatTruncatedError';
    this.maxTokens = maxTokens;
  }
}
