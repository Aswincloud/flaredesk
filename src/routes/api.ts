import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import type { Actor } from '../lib/audit';
import { findApiKey, type ApiKeyRow } from '../lib/apikeys';
import type { WorkspaceRow } from '../lib/context';
import { depsFrom } from '../lib/context';
import { now, scoped, type Scoped } from '../lib/db';
import { rateLimit } from '../lib/ratelimit';
import { downloadResponse } from '../lib/http';
import {
  addMessageOp,
  createTicketOp,
  getArticleOp,
  getContactOp,
  getTicketOp,
  listArticlesOp,
  listGroupsOp,
  listMembersOp,
  listTicketsOp,
  searchContactsOp,
  ticketByNumber,
  updateTicketOp,
  type OpCtx,
  type OpResult,
} from '../lib/ticketops';

// JSON REST API, authenticated with workspace API keys (Bearer). Documented in docs/api.md.

type ApiEnv = { Bindings: Env; Variables: { key: ApiKeyRow; ws: Scoped; workspace: WorkspaceRow } };
type C = Context<ApiEnv>;

export const api = new Hono<ApiEnv>();

export function apiError(c: Context, status: number, code: string, message: string) {
  return c.json({ error: { code, message } }, status as 400);
}


api.use('*', async (c, next) => {
  const h = c.req.header('Authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  const key = m ? await findApiKey(c.env.DB, m[1]!, 'workspace') : null;
  if (!key) return apiError(c, 401, 'unauthorized', 'Missing or invalid API key. Send `Authorization: Bearer fdk_…`.');
  if (!(await rateLimit(c.env.DB, key.workspace_id, `api:${key.id}`, 600, 60_000))) {
    return apiError(c, 429, 'rate_limited', 'Too many requests (600/minute per key).');
  }
  // Read-only keys may only use safe methods.
  if (key.scope === 'read' && c.req.method !== 'GET' && c.req.method !== 'HEAD') return apiError(c, 403, 'forbidden', 'This API key is read-only.');
  const ws = scoped(c.env.DB, key.workspace_id);
  const workspace = await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1');
  if (!workspace) return apiError(c, 401, 'unauthorized', 'Workspace no longer exists.');
  c.set('key', key);
  c.set('ws', ws);
  c.set('workspace', workspace);
  // Best effort, not worth failing the request over.
  await ws.run('UPDATE api_keys SET last_used_at = ?2 WHERE workspace_id = ?1 AND id = ?3', now(), key.id).catch(() => {});
  await next();
});

const actor = (c: C): Actor => ({ type: 'api', id: c.get('key').id, name: `API: ${c.get('key').name}` });

/** JSON bodies are capped (attachments included) so one request can't exhaust isolate memory. */
export const MAX_JSON_BYTES = 30 * 1024 * 1024;

async function body(c: C): Promise<Record<string, unknown> | null> {
  if (Number(c.req.header('Content-Length') ?? '0') > MAX_JSON_BYTES) return null;
  try {
    // Content-Length is absent on chunked uploads, so check what actually arrived.
    const text = await c.req.text();
    if (text.length > MAX_JSON_BYTES) return null;
    const b: unknown = JSON.parse(text);
    return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const opCtx = (c: C): OpCtx => ({
  deps: depsFrom(c),
  ws: c.get('ws'),
  workspace: c.get('workspace'),
  actor: actor(c),
  me: null,
  // Article URLs follow the request origin here, as they always have on REST.
  origin: new URL(c.req.url).origin,
});

/** Maps an operation result to the REST envelope. */
function reply<T>(c: C, r: OpResult<T>, status: 200 | 201 = 200) {
  return 'error' in r ? apiError(c, r.error.status, r.error.code, r.error.message) : c.json({ data: r.data }, status);
}

/** Keeps the historical order: an unknown ticket is a 404 even when the body is not JSON. */
async function badBody(c: C) {
  return (await ticketByNumber(c.get('ws'), c.req.param('number') ?? '')) ? apiError(c, 400, 'invalid_json', 'Body must be a JSON object.') : apiError(c, 404, 'not_found', 'No such ticket.');
}

api.get('/tickets', async (c) => c.json(await listTicketsOp(opCtx(c), c.req.query())));

api.post('/tickets', async (c) => {
  const b = await body(c);
  if (!b) return apiError(c, 400, 'invalid_json', 'Body must be a JSON object.');
  return reply(c, await createTicketOp(opCtx(c), b, { attachments: true }), 201);
});

api.get('/tickets/:number', async (c) => reply(c, await getTicketOp(opCtx(c), c.req.param('number'))));

api.post('/tickets/:number/messages', async (c) => {
  const b = await body(c);
  if (!b) return badBody(c);
  return reply(c, await addMessageOp(opCtx(c), c.req.param('number'), b, { attachments: true, allowRequester: true }), 201);
});

api.patch('/tickets/:number', async (c) => {
  const b = await body(c);
  if (!b) return badBody(c);
  return reply(c, await updateTicketOp(opCtx(c), c.req.param('number'), b));
});

// --- Team ----------------------------------------------------------------------

api.get('/members', async (c) => c.json({ data: await listMembersOp(opCtx(c)) }));

api.get('/groups', async (c) => c.json({ data: await listGroupsOp(opCtx(c)) }));

// --- Contacts ------------------------------------------------------------------

api.get('/contacts', async (c) => c.json(await searchContactsOp(opCtx(c), c.req.query())));

api.get('/contacts/:id', async (c) => reply(c, await getContactOp(opCtx(c), c.req.param('id'))));

// --- Help center articles -------------------------------------------------------

api.get('/articles', async (c) => c.json({ data: await listArticlesOp(opCtx(c), c.req.query('published')) }));

api.get('/articles/:id', async (c) => reply(c, await getArticleOp(opCtx(c), c.req.param('id'))));

api.get('/attachments/:id', async (c) => {
  const a = await c.get('ws').first<{ r2_key: string; filename: string; content_type: string }>(
    'SELECT r2_key, filename, content_type FROM attachments WHERE workspace_id = ?1 AND id = ?2',
    c.req.param('id'),
  );
  const obj = a && c.env.FILES ? await c.env.FILES.get(a.r2_key) : null;
  if (!a || !obj) return apiError(c, 404, 'not_found', 'Attachment not found.');
  return downloadResponse(obj, a.filename, a.content_type);
});

// Sub-app notFound handlers are not used once mounted, so catch-all explicitly.
api.all('*', (c) => apiError(c, 404, 'not_found', 'Unknown endpoint.'));
api.onError((err, c) => {
  console.error('api error', err);
  return apiError(c, 500, 'internal_error', 'Something went wrong.');
});
