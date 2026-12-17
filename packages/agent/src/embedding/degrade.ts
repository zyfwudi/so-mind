import { EmbeddingError, type Embedder } from '@so-memory/mem';

/**
 * How long a vector arm stays parked after a failure before the next call
 * retries it. Without this, a dead relay would pay the full timeout on every
 * single remember/recall; with it, one failure buys a quiet window in which the
 * memory keeps working vectorless.
 */
const DEFAULT_COOLDOWN_MS = 30_000;

export interface DegradeOptions {
  /** Silence window after a failure, in ms. Default 30s. */
  cooldownMs?: number;
  /** Warning sink. Default `console.warn`; tests inject a spy. */
  onDegrade?: (info: { error: Error; until: number }) => void;
  /** Clock override for tests. Default `Date.now`. */
  now?: () => number;
}

/**
 * Is this failure "the backend is down" rather than "the caller is wrong"?
 *
 * Only transport-level failures qualify. A dimension mismatch or a malformed
 * envelope is a real bug and must keep throwing — silently degrading those
 * would hide corrupt-vector bugs behind a working-looking vectorless memory.
 */
export function isBackendFailure(err: unknown): err is Error {
  if (!(err instanceof Error)) return false;
  // `HttpEmbedder` transport faults (unreachable, timeout) carry this class.
  if (err instanceof EmbeddingError) return true;
  // Gateway/OpenAI parse paths raise plain Errors; match only their HTTP-failure
  // shapes. Both truncate the body, so this never sees user content.
  return /embeddings (request failed|failed \((?:HTTP )?\d{3})/.test(err.message);
}

export interface DegradingEmbedder extends Embedder {
  /** True while the arm is parked after a failure. */
  readonly degraded: boolean;
  /** Epoch ms until which the arm stays parked (0 when healthy). */
  degradedUntil(): number;
}

/**
 * Wrap an embedder so a backend outage degrades to vectorless instead of
 * failing every write and read.
 *
 * Why the agent layer: the kernel has no policy about availability — it either
 * has an embedder or does not. "Try the remote, fall back to local arms on
 * outage, probe again after a cooldown" is orchestration, which is exactly the
 * agent facade's job (same reasoning as the protocol adapters next to it).
 *
 * The wrapper does not swallow the failure itself: it rethrows so the caller
 * can retry the operation vectorless (see `AgentMemory`), while recording the
 * outage so later calls skip the doomed request entirely.
 */
export function withDegrade(provider: Embedder, opts: DegradeOptions = {}): DegradingEmbedder {
  const cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const now = opts.now ?? Date.now;
  const warn = opts.onDegrade ?? defaultWarn;
  let until = 0;

  const parked = () => now() < until;
  const trip = (err: unknown) => {
    if (!isBackendFailure(err)) return false;
    const wasHealthy = !parked();
    until = now() + cooldownMs;
    if (wasHealthy) warn({ error: err, until });
    return true;
  };

  const wrapped = Object.create(provider) as DegradingEmbedder;
  Object.defineProperty(wrapped, 'degraded', { get: parked, enumerable: true });
  wrapped.degradedUntil = () => until;

  wrapped.embedDocuments = async (texts) => {
    if (parked()) throw parkError(until);
    try {
      return await provider.embedDocuments(texts);
    } catch (err) {
      trip(err);
      throw err;
    }
  };
  wrapped.embedQuery = async (text) => {
    if (parked()) throw parkError(until);
    try {
      return await provider.embedQuery(text);
    } catch (err) {
      trip(err);
      throw err;
    }
  };
  return wrapped;
}

function parkError(until: number): EmbeddingError {
  return new EmbeddingError(
    `embedding backend is degraded until ${new Date(until).toISOString()} after a transport failure`,
  );
}

function defaultWarn({ error, until }: { error: Error; until: number }): void {
  // Name + message only: the transport layer already strips headers and body.
  console.warn(
    `embedding backend unavailable (${error.message}) — serving the vectorless lane until ${new Date(until).toISOString()}`,
  );
}

export function isDegradingEmbedder(e: Embedder | undefined): e is DegradingEmbedder {
  return typeof (e as DegradingEmbedder | undefined)?.degradedUntil === 'function';
}
