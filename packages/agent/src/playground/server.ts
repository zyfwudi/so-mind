import { timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { MemoryTrack } from '@so-mind/mem';
import { PlaygroundError } from './playground.js';
import type { MemoryLayer } from '@so-mind/mem';
import { normalizeSharing } from '../acl.js';
import { parseSources } from '../agent-memory/source-scope.js';
import {
  INJECTION_DEFAULTS,
  type InjectionSettings,
  InjectionSettingsError,
  parseInjectionSettings,
  readInjectionSettings,
  writeInjectionSettings,
} from '../injection-settings.js';
import { WriteDeniedError } from '../agent-memory/types.js';
import { chatEnvLocks, effectiveChatSettings } from '../chat/config.js';
import type { GatewayChatConfig } from '../gateway/config.js';
import {
  CHAT_MAX_TOKENS_MAX,
  CHAT_MAX_TOKENS_MIN,
  type ChatSettings,
  ChatSettingsError,
  parseChatSettings,
  readChatSettings,
  writeChatSettings,
} from '../chat/settings.js';
import {
  type ListMemoriesInput,
  type MemoryBrowser,
  PlaygroundBusy,
  type RecallAs,
  type RecallInput,
} from './memories.js';
import type { Playground } from './playground.js';
import type { PlaygroundArm, PlaygroundRecallInput } from './types.js';

/** Upload cap. Playground docs are text; this bounds memory use per request. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

export interface PlaygroundServerOptions {
  playground: Playground;
  /** Enables the `/api/memories` and `/api/knowledge/ingest` routes. */
  memories?: MemoryBrowser;
  /**
   * When set, every `/api/*` request must carry `Authorization: Bearer <token>`.
   * Recommended whenever `host` is not loopback.
   */
  token?: string;
  /**
   * A second bearer token for the scheduler. Only this token may recall as another
   * identity (`as` on `POST /api/recall`). It cannot be the same as `token`.
   */
  schedulerToken?: string;
  /** Store directory holding `config.json`. Enables `GET|PUT /api/settings/chat`. */
  storeDir?: string;
  /** Explicit chat configuration pins these settings; no connection or credentials are exposed. */
  gatewayChat?: GatewayChatConfig;
  /**
   * Extra browser origins allowed to call the API (e.g. the Vite dev server).
   * Requests without an `Origin` header (curl, same-origin GET) are always fine.
   */
  allowedOrigins?: readonly string[];
  log?: (msg: string) => void;
}

/**
 * HTTP shell for the playground. No framework: five JSON routes under `/api`.
 *
 *   GET    /api/playground/status
 *   GET    /api/playground/documents
 *   POST   /api/playground/documents      { name, content, track? }
 *   DELETE /api/playground/documents/:id
 *   POST   /api/playground/recall         { query, k?, arms?, weights?, ... }
 *
 * Every `GET /api/memories*` also honours `X-So-Memory-As: <agentId>`: it answers as
 * that agent would, read-only. Any non-GET carrying the header is a 403.
 *
 * With `memories` set, the whole store (not just playground uploads) is browsable:
 *
 *   GET    /api/whoami                    the identity the panel acts as (+ roles, memberships)
 *   GET    /api/access                    that identity's write rights, the tier glossary, role matrix
 *   GET    /api/adopt                     preview re-owning pre-identity memory (read-only)
 *   POST   /api/adopt                     { confirm: true, limit? } back up the store, then re-own
 *   GET    /api/memories?track=&layer=&q=&folder=&tag=&agent=&offset=&limit=
 *   POST   /api/memories                  { content, folder?, draft? }   new note (draft = not recalled)
 *   GET|POST /api/summaries/backfill      preview / write the recall entries for summaries already stored
 *   POST   /api/profiles                  { content }   a profile you write: pinned, never rewritten or forgotten
 *   POST   /api/sessions/:id/distill      read only the text added to a session since its last distill
 *   GET    /api/workspace?key=            one project: its description and its CLAUDE.md / AGENTS.md as last read
 *   POST   /api/workspace/understanding   { key, content }   a description you wrote for the project
 *   POST   /api/workspace/understanding/generate   { key }   have the model describe the project
 *   POST   /api/profiles/rebuild          fold new personal facts into the distilled profile now
 *   GET    /api/memories/facets           folders + tags with counts
 *   GET    /api/memories/stats            counts by track / layer, superseded, latest update
 *   GET    /api/memories/:id
 *   PATCH  /api/memories/:id              { content?, folder? } or { sharing: { visibility, scopeTags?,
 *                                         allowAgents?, allowUsers?, allowRoles?, taskId? } } (alone)
 *   GET    /api/memories/:id/links        outgoing [[links]] + backlinks
 *   GET    /api/memories/graph            notes + documents as nodes, links as edges (unresolved = missing)
 *   GET    /api/memories/graph/search?q=  chunks whose heading matches, across collapsed documents
 *   GET    /api/memories/:id/blocks       the chunks of one document as graph blocks (title, parent)
 *   GET    /api/memories/:id/graph?depth= the graph around one note or document, 1 or 2 links out (max 60 nodes)
 *   GET    /api/memories/:id/document     the imported document it belongs to, chunk by chunk
 *   (list) ?collapse=sections             one row per imported document, not per section
 *   DELETE /api/memories/:id
 *   POST   /api/knowledge/ingest          { name, content, draft? }   draft = keep as a note, not recalled
 *   GET    /api/injection?workspace=      what an agent there is handed whole each turn: the persona, pinned
 *                                         profiles and that project's description, under the saved setting
 *                                         (`persona=` / `project=` = inject|recall try one out unsaved)
 *   GET|PUT /api/settings/injection       { persona, project } each inject (whole, every turn) or recall (by query)
 *   POST   /api/recall                    { query, k?, tracks?, taskId?, sources?, as? }  read-only recall with the ACL
 *                                         rule behind every hit. `as: { userId, agentId, roles?, memberships? }`
 *                                         recalls as someone else and needs `schedulerToken`; any other
 *                                         caller naming `as` gets 403.
 */
export function createPlaygroundServer(opts: PlaygroundServerOptions): Server {
  const log = opts.log ?? (() => {});
  const origins = new Set(opts.allowedOrigins ?? []);

  return createServer((req, res) => {
    handle(req, res).catch((err) => {
      // Full detail stays in the log; the caller only gets a generic message.
      log(`unhandled: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      // Browsers attach Origin to cross-site requests; refusing unknown ones blocks
      // drive-by pages from reaching a localhost API (CSRF / DNS rebinding).
      if (!origins.has(origin)) return send(res, 403, { error: 'origin not allowed' });
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-headers', 'content-type, authorization, x-so-mind-as, x-so-memory-as');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return void res.end();
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (path === '/healthz') return send(res, 200, { ok: true });
    if (!path.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    const isScheduler = !!opts.schedulerToken && authorized(req, opts.schedulerToken);
    if (opts.token && !isScheduler && !authorized(req, opts.token)) {
      res.setHeader('www-authenticate', 'Bearer');
      return send(res, 401, { error: 'unauthorized' });
    }
    // A scheduler token is for recall only: it must not open the panel's read or write routes.
    if (isScheduler && `${req.method} ${path}` !== 'POST /api/recall') {
      return send(res, 403, { error: 'scheduler token may only call POST /api/recall' });
    }

    try {
      const route = `${req.method} ${path}`;
      if (route === 'GET /api/playground/status') {
        return send(res, 200, await opts.playground.status());
      }
      if (route === 'GET /api/playground/documents') {
        return send(res, 200, await opts.playground.listDocuments());
      }
      if (route === 'POST /api/playground/documents') {
        const body = asObject(await readJson(req));
        const doc = await opts.playground.upload({
          name: str(body.name, 'name'),
          content: str(body.content, 'content'),
          ...(body.track === 'episodic' || body.track === 'knowledge' ? { track: body.track } : {}),
        });
        return send(res, 201, doc);
      }
      if (route === 'POST /api/playground/recall') {
        const body = asObject(await readJson(req));
        return send(res, 200, await opts.playground.recall(parseRecall(body)));
      }
      if (opts.storeDir && route === 'GET /api/settings/chat') {
        return send(res, 200, chatSettingsView(opts.storeDir, opts.gatewayChat));
      }
      if (opts.storeDir && route === 'PUT /api/settings/chat') {
        const locks = chatSettingsLocks(opts.gatewayChat);
        const stored = readChatSettings(opts.storeDir);
        const body = asObject(await readJson(req));
        // A field pinned by the environment keeps its stored value, so a stale form cannot rewrite it.
        const merged = {
          enabled: locks.enabled ? stored.enabled : body.enabled,
          model: locks.model ? stored.model : body.model,
          maxTokens: locks.maxTokens ? stored.maxTokens : body.maxTokens,
        };
        let next: ChatSettings;
        try {
          next = parseChatSettings(merged);
        } catch (err) {
          if (err instanceof ChatSettingsError) throw new BadRequest(err.message);
          throw err;
        }
        writeChatSettings(opts.storeDir, next);
        // Names only: the values are not secrets, but the log is not the place for a config dump.
        const changed = (['enabled', 'model', 'maxTokens'] as const).filter(
          (k) => next[k] !== stored[k],
        );
        log(`chat settings saved (changed: ${changed.join(', ') || 'none'})`);
        return send(res, 200, chatSettingsView(opts.storeDir, opts.gatewayChat));
      }
      if (opts.storeDir && route === 'GET /api/settings/injection') {
        return send(res, 200, injectionSettingsView(opts.storeDir));
      }
      if (opts.storeDir && route === 'PUT /api/settings/injection') {
        // A previewed agent is read-only by construction; settings are the panel's own.
        if (viewerHeader(req) !== undefined) {
          return send(res, 403, { error: 'viewing as another agent is read-only' });
        }
        const body = asObject(await readJson(req));
        let next: InjectionSettings;
        try {
          next = parseInjectionSettings(body);
        } catch (err) {
          if (err instanceof InjectionSettingsError) throw new BadRequest(err.message);
          throw err;
        }
        const before = readInjectionSettings(opts.storeDir);
        writeInjectionSettings(opts.storeDir, next);
        const changed = (['persona', 'project'] as const).filter((k) => next[k] !== before[k]);
        log(`injection settings saved (changed: ${changed.join(', ') || 'none'})`);
        return send(res, 200, injectionSettingsView(opts.storeDir));
      }
      const memories = opts.memories;
      if (memories && route === 'POST /api/recall') {
        const body = asObject(await readJson(req));
        const as = body.as === undefined ? undefined : parseRecallAs(body.as);
        if (as && !isScheduler) {
          return send(res, 403, { error: 'recalling as another identity needs the scheduler token' });
        }
        if (as) log(`recall as ${as.userId} (${as.agentId}) for the scheduler`);
        return send(res, 200, await memories.recall(parseMemoryRecall(body), as));
      }
      if (memories) {
        // Viewing as another agent is read-only by construction: the facade has no
        // write methods, and a write request that names a viewer is refused outright
        // so a stale tab can never write while the banner says "viewing as".
        const viewAs = viewerHeader(req);
        if (viewAs !== undefined && req.method !== 'GET') {
          return send(res, 403, { error: 'viewing as another agent is read-only' });
        }
        const view = viewAs === undefined ? memories : await memories.viewAs(viewAs);
        if (!view) return send(res, 400, { error: 'unknown agent' });

        if (route === 'GET /api/whoami') return send(res, 200, memories.identity());
        // Always the panel's own identity: a previewed agent's rights are not shown here.
        if (route === 'GET /api/access') return send(res, 200, memories.access());
        // Legacy ownership migration: GET previews (never writes); POST runs it and
        // must say `confirm: true`, so a stray request cannot rewrite the store.
        if (route === 'GET /api/adopt')
          return send(res, 200, await memories.adopt({ dryRun: true }));
        if (route === 'POST /api/adopt') {
          const body = asObject(await readJson(req));
          if (body.confirm !== true)
            throw new BadRequest('set "confirm": true to run the migration');
          const limit = body.limit;
          if (
            limit !== undefined &&
            (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)
          ) {
            throw new BadRequest('limit must be a positive integer');
          }
          return send(
            res,
            200,
            await memories.adopt({ dryRun: false, ...(limit ? { limit } : {}) }),
          );
        }
        // Recall for sessions distilled before recaps were recalled: GET previews, POST writes.
        if (route === 'GET /api/summaries/backfill')
          return send(res, 200, await memories.backfillSummaries({ dryRun: true }));
        if (route === 'POST /api/summaries/backfill')
          return send(res, 200, await memories.backfillSummaries({ dryRun: false }));
        if (route === 'GET /api/memories') {
          return send(res, 200, await view.list(parseListQuery(url.searchParams)));
        }
        if (route === 'POST /api/knowledge/ingest') {
          const body = asObject(await readJson(req));
          const result = await memories.ingestText({
            name: str(body.name, 'name'),
            content: str(body.content, 'content'),
            ...(body.draft !== undefined ? { draft: flag(body.draft, 'draft') } : {}),
          });
          return send(res, 201, result);
        }
        if (route === 'GET /api/memories/facets') {
          const { tracks } = parseListQuery(url.searchParams);
          return send(res, 200, await view.facets(tracks ? { tracks } : {}));
        }
        if (route === 'GET /api/memories/graph') return send(res, 200, await view.graph());
        if (route === 'GET /api/memories/graph/search') {
          const q = url.searchParams.get('q') ?? '';
          const raw = url.searchParams.get('limit');
          const limit = raw === null ? undefined : Number(raw);
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
            throw new BadRequest('limit must be a positive integer');
          }
          return send(res, 200, await view.searchBlocks(q, limit));
        }
        if (route === 'GET /api/memories/stats') return send(res, 200, await view.stats());
        // What an agent in `workspace` is handed whole on every turn, under the current setting.
        // The panel's own identity only: a previewed agent's persona is not shown here.
        if (route === 'GET /api/injection') {
          const workspace = url.searchParams.get('workspace');
          // `persona` and `project` try a setting out without saving it; the rest come from the file.
          const saved = opts.storeDir ? readInjectionSettings(opts.storeDir) : INJECTION_DEFAULTS;
          let trial: InjectionSettings;
          try {
            trial = parseInjectionSettings({
              persona: url.searchParams.get('persona') ?? saved.persona,
              project: url.searchParams.get('project') ?? saved.project,
            });
          } catch (err) {
            if (err instanceof InjectionSettingsError) throw new BadRequest(err.message);
            throw err;
          }
          return send(res, 200, {
            settings: saved,
            items: await memories.injectionPreview(workspace === null ? undefined : workspace, trial),
          });
        }
        if (route === 'POST /api/memories') {
          const body = asObject(await readJson(req));
          const created = await memories.create({
            content: str(body.content, 'content'),
            ...(body.folder !== undefined ? { folder: str(body.folder, 'folder') } : {}),
            ...(body.draft !== undefined ? { draft: flag(body.draft, 'draft') } : {}),
          });
          return send(res, 201, created);
        }
        if (route === 'GET /api/workspace') {
          return send(res, 200, await memories.project(workspaceKey(url.searchParams.get('key'))));
        }
        if (route === 'POST /api/workspace/understanding') {
          const body = asObject(await readJson(req));
          return send(
            res,
            201,
            await memories.saveProjectUnderstanding(
              workspaceKey(body.key),
              str(body.content, 'content'),
            ),
          );
        }
        if (route === 'POST /api/workspace/understanding/generate') {
          const body = asObject(await readJson(req));
          return send(res, 200, await memories.generateProjectUnderstanding(workspaceKey(body.key)));
        }
        if (route === 'POST /api/profiles/rebuild') {
          return send(res, 200, await memories.rebuildPersona());
        }
        if (route === 'POST /api/profiles') {
          const body = asObject(await readJson(req));
          return send(res, 201, await memories.createProfile({ content: str(body.content, 'content') }));
        }
        const distillRoute = /^\/api\/sessions\/([^/]+)\/distill$/.exec(path);
        if (distillRoute && req.method === 'POST') {
          const out = await memories.distillSession(decodeURIComponent(distillRoute[1]));
          return out ? send(res, 200, out) : send(res, 404, { error: 'unknown memory' });
        }
        const localRoute = /^\/api\/memories\/([^/]+)\/graph$/.exec(path);
        if (localRoute && req.method === 'GET') {
          const raw = url.searchParams.get('depth');
          const depth = raw === null ? undefined : Number(raw);
          if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > 2)) {
            throw new BadRequest('depth must be 1 or 2');
          }
          const out = await view.localGraph(decodeURIComponent(localRoute[1]), depth);
          return out ? send(res, 200, out) : send(res, 404, { error: 'unknown memory' });
        }
        const blocksRoute = /^\/api\/memories\/([^/]+)\/blocks$/.exec(path);
        if (blocksRoute && req.method === 'GET') {
          const out = await view.blocks(decodeURIComponent(blocksRoute[1]));
          return out ? send(res, 200, out) : send(res, 404, { error: 'unknown memory' });
        }
        const docRoute = /^\/api\/memories\/([^/]+)\/document$/.exec(path);
        if (docRoute && req.method === 'GET') {
          const doc = await view.document(decodeURIComponent(docRoute[1]));
          return doc ? send(res, 200, doc) : send(res, 404, { error: 'unknown memory' });
        }
        const linkRoute = /^\/api\/memories\/([^/]+)\/links$/.exec(path);
        if (linkRoute && req.method === 'GET') {
          const found = await view.links(decodeURIComponent(linkRoute[1]));
          return found ? send(res, 200, found) : send(res, 404, { error: 'unknown memory' });
        }
        const one = /^\/api\/memories\/([^/]+)$/.exec(path);
        if (one) {
          const id = decodeURIComponent(one[1]);
          if (req.method === 'PATCH') {
            const body = asObject(await readJson(req));
            if (body.sharing !== undefined) {
              // Sharing is applied on its own: mixing it with a text edit could leave
              // the text saved and the sharing refused (or the reverse).
              if (body.content !== undefined || body.folder !== undefined) {
                throw new BadRequest('sharing cannot be combined with content or folder');
              }
              const s = asObject(body.sharing);
              const parsed = normalizeSharing({ visibility: s.visibility, ...s });
              if (!parsed.ok) throw new BadRequest(parsed.error);
              const shared = await memories.setSharing(id, parsed.spec);
              return shared ? send(res, 200, shared) : send(res, 404, { error: 'unknown memory' });
            }
            const patch = {
              ...(body.content !== undefined ? { content: str(body.content, 'content') } : {}),
              ...(body.folder !== undefined ? { folder: str(body.folder, 'folder') } : {}),
              ...(body.draft !== undefined ? { draft: flag(body.draft, 'draft') } : {}),
            };
            if (Object.keys(patch).length === 0) throw new BadRequest('nothing to update');
            const updated = await memories.update(id, patch);
            return updated ? send(res, 200, updated) : send(res, 404, { error: 'unknown memory' });
          }
          if (req.method === 'GET') {
            const item = await view.get(id);
            return item ? send(res, 200, item) : send(res, 404, { error: 'unknown memory' });
          }
          if (req.method === 'DELETE') {
            // Unknown and not-permitted ids answer identically.
            return (await memories.remove(id))
              ? send(res, 200, { removed: 1 })
              : send(res, 404, { error: 'unknown memory' });
          }
        }
      }
      const del = /^\/api\/playground\/documents\/([^/]+)$/.exec(path);
      if (del && req.method === 'DELETE') {
        const removed = await opts.playground.removeDocument(decodeURIComponent(del[1]));
        return removed > 0
          ? send(res, 200, { removed })
          : send(res, 404, { error: 'unknown document' });
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof PlaygroundError || err instanceof BadRequest) {
        return send(res, err instanceof BodyTooLarge ? 413 : 400, { error: err.message });
      }
      if (err instanceof WriteDeniedError) return send(res, 403, { error: err.message });
      if (err instanceof PlaygroundBusy) return send(res, 409, { error: err.message });
      throw err;
    }
  }
}

class BadRequest extends Error {}

/** A workspace key as the panel sends it: `host/owner/repo` or `name-hash`, never empty or odd. */
function workspaceKey(v: unknown): string {
  if (typeof v !== 'string' || !/^[\w.@:/-]{1,200}$/.test(v)) {
    throw new BadRequest('key must be a workspace key');
  }
  return v;
}
class BodyTooLarge extends BadRequest {}

/**
 * What the panel shows: the values in force, the stored ones, and which fields the
 * environment pins. Processes already running keep the model they built at start.
 */
function injectionSettingsView(storeDir: string) {
  return { settings: readInjectionSettings(storeDir), defaults: INJECTION_DEFAULTS };
}

function chatSettingsLocks(chat?: GatewayChatConfig) {
  const locks = chatEnvLocks();
  return {
    enabled: locks.enabled || chat?.enabled !== undefined,
    model: locks.model || chat?.model !== undefined,
    maxTokens: chat?.maxTokens !== undefined,
  };
}

function chatSettingsView(storeDir: string, chat?: GatewayChatConfig) {
  const stored = readChatSettings(storeDir);
  return {
    effective: effectiveChatSettings(stored, process.env, { chat }),
    stored,
    locked: chatSettingsLocks(chat),
    limits: { maxTokensMin: CHAT_MAX_TOKENS_MIN, maxTokensMax: CHAT_MAX_TOKENS_MAX },
  };
}

/** A single-valued request header, trimmed; empty counts as absent. */
/** Both headers carry the same read-only preview restriction during migration. */
function viewerHeader(req: IncomingMessage): string | undefined {
  const current = headerValue(req, 'x-so-mind-as');
  const legacy = headerValue(req, 'x-so-memory-as');
  if (current !== undefined && legacy !== undefined && current !== legacy) {
    throw new BadRequest('conflicting viewer headers');
  }
  return current ?? legacy;
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  const one = Array.isArray(v) ? v[0] : v;
  const t = one?.trim();
  return t ? t : undefined;
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge('request body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest('invalid JSON body');
  }
}

function parseRecallAs(v: unknown): RecallAs {
  const o = asObject(v);
  const list = (x: unknown, field: string): string[] | undefined => {
    if (x === undefined) return undefined;
    if (!Array.isArray(x) || !x.every((e) => typeof e === 'string')) {
      throw new BadRequest(`as.${field} must be an array of strings`);
    }
    return x as string[];
  };
  const roles = list(o.roles, 'roles');
  const memberships = list(o.memberships, 'memberships');
  return {
    userId: str(o.userId, 'as.userId'),
    agentId: str(o.agentId, 'as.agentId'),
    ...(roles ? { roles } : {}),
    ...(memberships ? { memberships } : {}),
  };
}

function parseMemoryRecall(body: Record<string, unknown>): RecallInput {
  const out: RecallInput = { query: str(body.query, 'query') };
  if (body.k !== undefined) {
    if (typeof body.k !== 'number' || !Number.isInteger(body.k) || body.k < 1 || body.k > 100) {
      throw new BadRequest('k must be an integer from 1 to 100');
    }
    out.k = body.k;
  }
  if (body.tracks !== undefined) {
    if (!Array.isArray(body.tracks) || !body.tracks.every((t) => t === 'episodic' || t === 'knowledge')) {
      throw new BadRequest('tracks must be a subset of episodic, knowledge');
    }
    out.tracks = body.tracks as MemoryTrack[];
  }
  if (body.taskId !== undefined) out.taskId = str(body.taskId, 'taskId');
  if (body.sources !== undefined) {
    const parsed = parseSources(body.sources);
    if (!parsed.ok) throw new BadRequest(parsed.error);
    out.sources = parsed.sources;
  }
  return out;
}

function asObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new BadRequest('body must be a JSON object');
  }
  return v as Record<string, unknown>;
}

const LAYERS = new Set<string>(['L0', 'L1', 'L2']);

/** Comma lists for `track` / `layer`; unknown values are a 400, not silently ignored. */
function parseListQuery(q: URLSearchParams): ListMemoriesInput {
  const out: ListMemoriesInput = {};
  const csv = (name: string): string[] | undefined => {
    const raw = q.get(name);
    return raw ? raw.split(',').filter(Boolean) : undefined;
  };
  const tracks = csv('track');
  if (tracks) {
    if (!tracks.every((t) => t === 'episodic' || t === 'knowledge')) {
      throw new BadRequest('track must be a subset of episodic, knowledge');
    }
    out.tracks = tracks as MemoryTrack[];
  }
  const layers = csv('layer');
  if (layers) {
    if (!layers.every((l) => LAYERS.has(l)))
      throw new BadRequest('layer must be a subset of L0, L1, L2');
    out.layers = layers as MemoryLayer[];
  }
  const text = q.get('q');
  if (text) out.text = text;
  // `folder=` (present but empty) means "unfiled"; absent means "any".
  if (q.has('folder')) out.folder = q.get('folder') ?? '';
  const agent = q.get('agent');
  if (agent) out.agent = agent;
  const tag = q.get('tag');
  if (tag) out.tag = tag.toLowerCase();
  if (q.get('collapse') === 'sections') out.collapseSections = true;
  for (const key of ['offset', 'limit'] as const) {
    const raw = q.get(key);
    if (raw === null) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0)
      throw new BadRequest(`${key} must be a non-negative integer`);
    out[key] = n;
  }
  return out;
}

const ARMS = new Set<string>(['vector', 'fts', 'graph_fts', 'graph_expand']);

/** Whitelist-parse the recall body; unknown fields are dropped, bad types are a 400. */
function parseRecall(body: Record<string, unknown>): PlaygroundRecallInput {
  const out: PlaygroundRecallInput = { query: str(body.query, 'query') };
  if (body.k !== undefined) {
    if (typeof body.k !== 'number' || !Number.isFinite(body.k))
      throw new BadRequest('k must be a number');
    out.k = body.k;
  }
  if (body.arms !== undefined) {
    if (
      !Array.isArray(body.arms) ||
      !body.arms.every((a) => typeof a === 'string' && ARMS.has(a))
    ) {
      throw new BadRequest(`arms must be a subset of ${[...ARMS].join(', ')}`);
    }
    out.arms = body.arms as PlaygroundArm[];
  }
  if (body.weights !== undefined) {
    const w = asObject(body.weights);
    const weights: Partial<Record<PlaygroundArm, number>> = {};
    for (const [arm, val] of Object.entries(w)) {
      if (!ARMS.has(arm) || typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        throw new BadRequest('weights must map known arms to non-negative numbers');
      }
      weights[arm as PlaygroundArm] = val;
    }
    out.weights = weights;
  }
  for (const flag of ['adaptiveFusion', 'ruleExpand', 'compareArms'] as const) {
    if (body[flag] === undefined) continue;
    if (typeof body[flag] !== 'boolean') throw new BadRequest(`${flag} must be a boolean`);
    out[flag] = body[flag] as boolean;
  }
  if (body.tracks !== undefined) {
    if (
      !Array.isArray(body.tracks) ||
      !body.tracks.every((t) => t === 'episodic' || t === 'knowledge')
    ) {
      throw new BadRequest('tracks must be a subset of episodic, knowledge');
    }
    out.tracks = body.tracks as MemoryTrack[];
  }
  return out;
}

function flag(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') throw new BadRequest(`${field} must be true or false`);
  return v;
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string') throw new BadRequest(`${field} must be a string`);
  return v;
}
