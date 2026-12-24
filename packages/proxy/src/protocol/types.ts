/**
 * Shared protocol contract. Each protocol module (openai / anthropic) exports
 * the same pure-function surface so the server can dispatch by endpoint without
 * knowing the wire format. All functions are pure (zero IO) → unit-testable.
 */

/** A parsed request body — kept `unknown`-ish; each module narrows internally. */
export type RequestBody = Record<string, unknown>;

/**
 * A layered injection plan — the shell's answer to "which memory goes where so
 * it costs the least token". Both fields are plain text (already rendered) and
 * either may be empty (→ that tier is skipped).
 *
 * The split exists to protect the upstream KV cache: the stable prefix is
 * cross-turn invariant so it stays cache-hot, while per-turn dynamic recall
 * MUST NOT touch the prefix (a changing prefix busts the whole cache) — it
 * rides at the tail of `messages` instead. See `render.ts#renderInjection`.
 */
export interface InjectionPlan {
  /**
   * Cross-turn-stable memory (pinned / L2 / L3) → the system prefix. Empty
   * string means "leave the prefix untouched".
   */
  stablePrefix: string;
  /**
   * This turn's dynamic recall (L1 facts / lessons / relevance) → injected as a
   * message just before the last user turn, never into the prefix. Empty means
   * "inject nothing dynamic".
   */
  dynamicContext: string;
}

export interface Protocol {
  /** Endpoint path this protocol serves (exact match on `POST`). */
  readonly path: string;
  /** Human label for logs. */
  readonly name: 'openai' | 'anthropic' | 'responses';

  /**
   * Extract the recall query from a request body — the latest user message
   * text. Returns '' when none is found (server then skips injection).
   */
  extractQuery(body: RequestBody): string;

  /**
   * Extract the most recent assistant message text from the request history.
   * Used for progressive-disclosure expansion (P3): the shell scans the model's
   * previous turn for `<<expand:…>>` markers and injects the resolved bodies
   * into this turn. Returns '' when there's no prior assistant turn.
   */
  extractLastAssistantText(body: RequestBody): string;

  /**
   * Return a NEW body with the layered `plan` injected: `stablePrefix` merged
   * into the system prefix (additive, ahead of the caller's own), and
   * `dynamicContext` placed just before the last user turn. Never mutates the
   * input. When both fields are empty the body is returned as-is.
   */
  injectContext(body: RequestBody, plan: InjectionPlan): RequestBody;

  /**
   * Synthesize the text to capture from this turn: the user's question paired
   * with the assistant's reply. Returns null when there's nothing worth saving
   * (empty reply).
   */
  extractCaptureText(body: RequestBody, assistantText: string): string | null;

  /**
   * Aggregate the assistant's full text from a stream of SSE chunk strings
   * (raw bytes decoded to string, in arrival order). Used only for capture —
   * never alters what's forwarded to the client.
   */
  aggregateStream(sseChunks: string[]): string;

  /**
   * Extract the assistant's full text from a complete (non-streamed) upstream
   * JSON response body. Returns '' when it can't be parsed.
   */
  extractResponseText(responseBody: unknown): string;
}
