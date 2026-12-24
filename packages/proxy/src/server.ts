import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { shouldRecall, type AgentMemory } from '@so-mind/agent';
import type { ProxyConfig } from './config.js';
import type { SessionDistiller } from './distill.js';
import { renderInjection } from './render.js';
import { anthropicProtocol } from './protocol/anthropic.js';
import { openaiProtocol } from './protocol/openai.js';
import { responsesProtocol, isStatefulResponses } from './protocol/responses.js';
import { once } from 'node:events';
import type { Protocol, RequestBody } from './protocol/types.js';

/** Header a client may set to tag captured memory with a session id. */
const SESSION_HEADER = 'x-so-mind-session';
const LEGACY_SESSION_HEADER = 'x-so-memory-session';
/**
 * Header a client may set to name the project the request comes from (see
 * `resolveWorkspace`). The proxy has no working directory of its own, so without it a turn is
 * simply untagged.
 */
const WORKSPACE_HEADER = 'x-so-mind-workspace';
const LEGACY_WORKSPACE_HEADER = 'x-so-memory-workspace';
/** A workspace key is `host/owner/repo` or `name-hash`; anything else is ignored, not stored. */
const WORKSPACE_PATTERN = /^[\w.@:/-]{1,200}$/;

/** Hop-by-hop / host headers we must not forward upstream. */
const STRIP_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-encoding', 'x-so-mind-client',
  SESSION_HEADER,
  WORKSPACE_HEADER,
  LEGACY_SESSION_HEADER,
  LEGACY_WORKSPACE_HEADER,
]);

export interface ServerDeps {
  agent: AgentMemory;
  config: ProxyConfig;
  /**
   * Idle-session distiller. When present, each successful capture `touch`es the
   * session so the distiller can distill → promote once it goes idle (the
   * proxy's session-end analog). Absent → capture-only (no persona chain).
   */
  distiller?: SessionDistiller;
  /** Log sink (defaults to console). Injectable for tests/quiet mode. */
  log?: (msg: string) => void;
}

/** Pick the protocol + upstream base for a request path. */
function route(path: string, config: ProxyConfig): { protocol: Protocol; upstream: string } | null {
  if (path === responsesProtocol.path) {
    return { protocol: responsesProtocol, upstream: config.openaiUpstream };
  }
  if (path === openaiProtocol.path) {
    return { protocol: openaiProtocol, upstream: config.openaiUpstream };
  }
  if (path === anthropicProtocol.path) {
    return { protocol: anthropicProtocol, upstream: config.anthropicUpstream };
  }
  return null;
}

/** Bounded request buffering, decoded once to preserve split UTF-8 characters. */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_REQUEST_BYTES) chunks.push(chunk);
      else chunks.length = 0;
    });
    req.on('end', () => resolve(size > MAX_REQUEST_BYTES ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('Request aborted')));
  });
}

/** Copy client request headers, dropping host/hop-by-hop ones. */
function forwardHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const nominated = new Set(req.headers.connection?.toLowerCase().split(',').map(v => v.trim()) ?? []);
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (STRIP_REQUEST_HEADERS.has(k.toLowerCase()) || nominated.has(k.toLowerCase())) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

/** Copy upstream response headers to the client, dropping encoding/length. */
function relayResponseHeaders(res: ServerResponse, upstream: Response): void {
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Let Node manage transfer framing; content-encoding is already decoded by
    // fetch when we read text, so forwarding it would mislabel the body.
    if (
      lower === 'content-length' ||
      lower === 'content-encoding' ||
      lower === 'transfer-encoding' || STRIP_REQUEST_HEADERS.has(lower)
    ) {
      return;
    }
    res.setHeader(key, value);
  });
}

/**
 * Inject memory into the request body: assemble a token-budgeted, explainable
 * working context via the agent facade, render it into a layered
 * `InjectionPlan` (durable → stable prefix, dynamic recall → per-turn tail),
 * then hand it to the protocol's pure `injectContext`. On any error the
 * original body is returned unchanged — injection must never break the forward
 * path.
 *
 * The stable/dynamic split is deliberate: per-turn recall stays OUT of the
 * cache-hot system prefix so it can't bust the upstream KV cache. Assembly runs
 * over ALL layers (`query`-driven relevance recall inside the facade) so
 * freshly-captured turns are visible immediately. When the vector arm is off we
 * gate the placeholder embedder out so it never scores.
 */
async function buildInjectedBody(
  deps: ServerDeps,
  protocol: Protocol,
  body: RequestBody,
  workspace: string | undefined,
): Promise<RequestBody> {
  if (protocol.name === 'responses' && isStatefulResponses(body)) return body;
  const query = protocol.extractQuery(body);
  // A turn with nothing to look up ("好的", a tool result) still carries the whole-injected items.
  // Skipping it would drop the stable block from the system prefix for that one request and bust
  // the upstream KV cache; searching on it would only bring in unrelated memories.
  const lookup = shouldRecall(query);
  try {
    const assembled = await deps.agent.assembleContext(
      {
        tokenBudget: deps.config.injectTokenBudget,
        ...(lookup ? { query } : { wholeOnly: true }),
      },
      undefined,
      workspace ? { workspace } : undefined,
    );
    const plan = renderInjection(assembled);

    // Progressive disclosure (P3): if the model's previous turn asked to expand
    // an index item (`<<expand:…>>`), resolve those bodies and fold them into
    // the dynamic tail — never the cache-hot prefix, same as recall. Best-effort:
    // a resolution failure leaves the plan untouched.
    const expanded = await expandFromPreviousTurn(deps, protocol, body);
    if (expanded) {
      plan.dynamicContext = plan.dynamicContext
        ? `${plan.dynamicContext}\n\n${expanded}`
        : expanded;
    }

    return protocol.injectContext(body, plan);
  } catch (err) {
    deps.log?.(`inject failed (forwarding unmodified): ${errMsg(err)}`);
    return body;
  }
}

/**
 * Resolve any `<<expand:…>>` markers the model emitted in its previous turn into
 * an injection block (P3). Reads the last assistant message from the request
 * history — the proxy is stateless, so the client's own message array is the
 * source of truth for what the model said last. Returns undefined when there's
 * no prior assistant turn or no marker resolved to anything.
 */
async function expandFromPreviousTurn(
  deps: ServerDeps,
  protocol: Protocol,
  body: RequestBody,
): Promise<string | undefined> {
  const prev = protocol.extractLastAssistantText(body);
  if (!prev) return undefined;
  return deps.agent.expandFromText(prev);
}

/**
 * Capture this turn as a new memory (fire-and-forget). Synthesizes Q/A text via
 * the protocol's pure `extractCaptureText`, then hands it to the facade's
 * `capture` — the single capture core (session-raw L0, low salience, redact +
 * dedup + kind tagging all inside the facade). Failures are logged, never
 * thrown: the client already has its response.
 *
 * On success, `touch` the session on the idle distiller (when configured and a
 * sessionId is known) so the persona chain (distill → promote) fires once the
 * session goes idle. The proxy is long-lived, so idle-timeout is its analog of
 * the Claude Code hook's `SessionEnd` event — see `distill.ts`.
 */
async function capture(
  deps: ServerDeps,
  protocol: Protocol,
  reqBody: RequestBody,
  assistantText: string,
  sessionId: string | undefined,
  workspace: string | undefined,
): Promise<void> {
  try {
    const text = protocol.extractCaptureText(reqBody, assistantText);
    if (!text) return;
    await deps.agent.capture(text, sessionId, workspace ? { workspace } : {});
    // Mark session activity for the idle distiller. Distillation is keyed by
    // sessionId (it folds a session's L0 buffer into one L1), so an untagged
    // turn can't be distilled — track only when we have a session.
    if (sessionId) deps.distiller?.touch(sessionId);
  } catch (err) {
    deps.log?.(`capture failed: ${errMsg(err)}`);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Forward a streaming (SSE) upstream response to the client while collecting
 * frames for capture. Bytes are relayed verbatim — the client sees exactly what
 * upstream sent; a decoded copy is aggregated only to synthesize the memory.
 */
async function pipeStreaming(
  deps: ServerDeps,
  protocol: Protocol,
  reqBody: RequestBody,
  sessionId: string | undefined,
  workspace: string | undefined,
  upstream: Response,
  res: ServerResponse,
): Promise<void> {
  res.statusCode = upstream.status;
  relayResponseHeaders(res, upstream);

  const reader = upstream.body?.getReader();
  if (!reader) {
    res.end();
    return;
  }
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  let collect = upstream.ok;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed) return;
      if (value) {
        bytes += value.byteLength;
        if (collect && bytes <= MAX_CAPTURE_BYTES) chunks.push(decoder.decode(value, { stream: true }));
        else { collect = false; chunks.length = 0; }
        if (!res.write(Buffer.from(value))) {
          // Close also releases backpressure if the client disconnects.
          const abort = new AbortController();
          const close = () => abort.abort();
          res.once('close', close);
          if (res.destroyed) abort.abort();
          try {
            await once(res, 'drain', { signal: abort.signal });
          } finally { res.off('close', close); }
        }
      }
    }
    if (res.destroyed) return;
    if (collect) chunks.push(decoder.decode());
    res.end();
    if (collect) void capture(deps, protocol, reqBody, protocol.aggregateStream(chunks), sessionId, workspace);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Forward a complete (non-streamed) upstream response, then capture. */
async function pipeBuffered(
  deps: ServerDeps,
  protocol: Protocol,
  reqBody: RequestBody,
  sessionId: string | undefined,
  workspace: string | undefined,
  upstream: Response,
  res: ServerResponse,
): Promise<void> {
  const text = await upstream.text();
  res.statusCode = upstream.status;
  relayResponseHeaders(res, upstream);
  res.end(text);

  // Capture from the parsed response body (best-effort JSON parse).
  if (!upstream.ok || res.destroyed || Buffer.byteLength(text) > MAX_CAPTURE_BYTES) return;
  let assistantText = '';
  try {
    assistantText = protocol.extractResponseText(JSON.parse(text));
  } catch {
    // Non-JSON (e.g. an upstream error page) — nothing to capture.
  }
  void capture(deps, protocol, reqBody, assistantText, sessionId, workspace);
}

/** Send a small JSON error to the client. */
function sendError(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ error: { message, type: 'so_mind_proxy_error' } }));
}

/** Abort upstream when the local caller disconnects, without retrying requests. */
function requestSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else res.once('close', () => controller.abort());
  return controller.signal;
}

async function relayCompatibility(req: IncomingMessage, res: ServerResponse, base: string): Promise<void> {
  const body = req.method === 'POST' ? await readBody(req) : undefined;
  if (body === null) { sendError(res, 413, 'Request too large'); return; }
  let upstream: Response;
  try {
    upstream = await fetch(`${base}${req.url}`, {
      method: req.method, headers: forwardHeaders(req), body,
      redirect: 'manual', signal: requestSignal(res),
    });
  } catch {
    sendError(res, 502, 'Upstream request failed');
    return;
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    sendError(res, 502, 'Upstream redirect not supported');
    return;
  }
  res.statusCode = upstream.status;
  relayResponseHeaders(res, upstream);
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

/** Handle one request: route → inject → forward → capture. */
async function handle(deps: ServerDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? '').split('?')[0];

  if (req.method === 'GET' && path === '/healthz') {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  // Fixed allowlist: compatibility endpoints are forwarded without recall/capture.
  // No catch-all route, arbitrary target URL or authentication substitution.
  if (req.method === 'HEAD' && path === '/api/hello') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
    sendError(res, 415, 'Compressed request bodies are not supported');
    return;
  }
  const passthrough =
    req.method === 'POST' && path === '/v1/messages/count_tokens' ? deps.config.anthropicUpstream :
    req.method === 'POST' && (path === '/v1/responses/compact' || path === '/v1/responses/input_tokens')
      ? deps.config.openaiUpstream :
    req.method === 'GET' && (path === '/v1/models' || /^\/v1\/models\/[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(path))
      ? (req.headers['x-so-mind-client'] === 'claude' || req.headers['anthropic-version']
        ? deps.config.anthropicUpstream : deps.config.openaiUpstream) : undefined;
  if (passthrough) {
    await relayCompatibility(req, res, passthrough);
    return;
  }
  const routed = route(path, deps.config);
  if (req.method !== 'POST' || !routed) {
    sendError(res, 404, `No route for ${req.method} ${path}`);
    return;
  }
  const { protocol, upstream } = routed;

  const rawBody = await readBody(req);
  if (rawBody === null) { sendError(res, 413, 'Request too large'); return; }
  let body: RequestBody;
  try {
    body = JSON.parse(rawBody) as RequestBody;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
  } catch {
    sendError(res, 400, 'Request body is not valid JSON');
    return;
  }

  // During the rename, old clients may still send the previous tagging headers.
  // Neither namespace is forwarded upstream. Conflicting identity tags fail closed.
  const sessionCurrent = req.headers[SESSION_HEADER];
  const sessionLegacy = req.headers[LEGACY_SESSION_HEADER];
  const workspaceCurrent = req.headers[WORKSPACE_HEADER];
  const workspaceLegacy = req.headers[LEGACY_WORKSPACE_HEADER];
  if ((sessionCurrent !== undefined && sessionLegacy !== undefined && sessionCurrent !== sessionLegacy) ||
      (workspaceCurrent !== undefined && workspaceLegacy !== undefined && workspaceCurrent !== workspaceLegacy)) {
    sendError(res, 400, 'Conflicting memory tags');
    return;
  }
  const sessionHeader = sessionCurrent ?? sessionLegacy;
  const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;
  const workspaceHeader = workspaceCurrent ?? workspaceLegacy;
  const workspace =
    typeof workspaceHeader === 'string' && WORKSPACE_PATTERN.test(workspaceHeader)
      ? workspaceHeader
      : undefined;
  const isStream = (body as { stream?: unknown }).stream === true;

  const injected = await buildInjectedBody(deps, protocol, body, workspace);

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(`${upstream}${req.url}`, {
      redirect: 'manual',
      signal: requestSignal(res),
      method: 'POST',
      headers: { ...forwardHeaders(req), 'content-type': 'application/json' },
      body: JSON.stringify(injected),
    });
  } catch (err) {
    sendError(res, 502, `Upstream request failed: ${errMsg(err)}`);
    return;
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    await upstreamRes.body?.cancel();
    sendError(res, 502, 'Upstream redirect not supported');
    return;
  }
  // Capture uses the ORIGINAL body (the user's real question), not the injected one.
  if (isStream) {
    await pipeStreaming(deps, protocol, body, sessionId, workspace, upstreamRes, res);
  } else {
    await pipeBuffered(deps, protocol, body, sessionId, workspace, upstreamRes, res);
  }
}

/**
 * Create the proxy HTTP server. Pure factory — does not listen; call
 * `.listen(port, host)` (or use `startProxy`). Every request is wrapped so a
 * handler throw becomes a 500 rather than crashing the process.
 */
export function createProxyServer(deps: ServerDeps): Server {
  return createServer((req, res) => {
    handle(deps, req, res).catch((err) => {
      deps.log?.(`unhandled: ${errMsg(err)}`);
      if (!res.headersSent) sendError(res, 500, 'Internal proxy error');
      else res.destroy();
    });
  });
}
