import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import type { Actor } from '../lib/audit';
import { findApiKey, type ApiKeyRow } from '../lib/apikeys';
import type { WorkspaceRow } from '../lib/context';
import { assignable, depsFrom, listMembers } from '../lib/context';
import { now, scoped, type Scoped } from '../lib/db';
import { rateLimit } from '../lib/ratelimit';
import { downloadResponse, MAX_FILES } from '../lib/http';
import { fieldInputFromApi, fieldsJson, fieldValues, listFields, normalizeValue, saveFieldValues } from '../lib/fields';
import { runRules } from '../lib/rules';
import { groupExists, listGroupsWithMembers } from '../lib/groups';
import { listTickets, normalizeFilter } from '../lib/search';
import { EMAIL_RE, normEmail } from '../lib/text';
import {
  addMessage,
  createTicket,
  getContact,
  getTicket,
  isPriority,
  isStatus,
  MAX_ATTACHMENT_BYTES,
  MAX_BODY,
  MAX_SUBJECT,
  type FileInput,
  messageJson,
  normTags,
  ticketJson,
  ticketTags,
  updateTicket,
  type MessageRow,
  type TicketChanges,
  type TicketRow,
} from '../lib/tickets';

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

const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * `attachments: [{ filename, content_type, content_base64 }]` → files, or an
 * error. Same limits as the UI: 10 files, 10 MB each (decoded).
 */
function apiFiles(raw: unknown): FileInput[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return 'attachments must be an array';
  if (raw.length > MAX_FILES) return `at most ${MAX_FILES} attachments`;
  const out: FileInput[] = [];
  for (const [i, a] of raw.entries()) {
    if (!a || typeof a !== 'object') return `attachments[${i}] must be an object`;
    const o = a as Record<string, unknown>;
    const b64 = typeof o['content_base64'] === 'string' ? o['content_base64'].replace(/\s+/g, '') : '';
    if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return `attachments[${i}].content_base64 must be base64`;
    if ((b64.length * 3) / 4 > MAX_ATTACHMENT_BYTES + 3) return `attachments[${i}] is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`;
    let bin: string;
    try {
      bin = atob(b64);
    } catch {
      return `attachments[${i}].content_base64 must be base64`;
    }
    const data = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) data[j] = bin.charCodeAt(j);
    out.push({ filename: s(o['filename']) || 'file', contentType: s(o['content_type']) || 'application/octet-stream', data: data.buffer });
  }
  return out;
}

async function withAttachments(ws: Scoped, messages: MessageRow[], ticketId: string) {
  const files = await ws.all<{ id: string; message_id: string | null; filename: string; content_type: string; size: number }>(
    'SELECT id, message_id, filename, content_type, size FROM attachments WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at',
    ticketId,
  );
  return messages.map((m) => ({
    ...messageJson(m),
    attachments: files.filter((f) => f.message_id === m.id).map((f) => ({ id: f.id, filename: f.filename, content_type: f.content_type, size: f.size })),
  }));
}

async function ticketOr404(c: C): Promise<TicketRow | null> {
  const n = c.req.param('number') ?? '';
  return /^\d{1,9}$/.test(n) ? getTicket(c.get('ws'), Number(n)) : null;
}

async function fullTicket(ws: Scoped, t: TicketRow) {
  const [tags, contact, fields] = await Promise.all([ticketTags(ws, t.id), getContact(ws, t.contact_id), fieldsJson(ws, t.id)]);
  return { ...ticketJson(t, tags), fields, requester: contact ? { id: contact.id, name: contact.name, email: contact.email } : null };
}

api.get('/tickets', async (c) => {
  const q = c.req.query();
  const perPage = Math.min(Math.max(parseInt(q['per_page'] ?? '25', 10) || 25, 1), 100);
  const f = normalizeFilter({ ...q, assignee: q['assignee'] === 'me' ? '' : q['assignee'] });
  const { rows, hasMore } = await listTickets(c.get('ws'), f, '', perPage);
  const ws = c.get('ws');
  const data = await Promise.all(rows.map(async (t) => ticketJson(t, await ticketTags(ws, t.id))));
  return c.json({ data, page: f.page, per_page: perPage, has_more: hasMore });
});

api.post('/tickets', async (c) => {
  const b = await body(c);
  if (!b) return apiError(c, 400, 'invalid_json', 'Body must be a JSON object.');
  const subject = s(b['subject']);
  const text = s(b['body']);
  const req = (b['requester'] ?? {}) as Record<string, unknown>;
  const email = normEmail(s(req['email']));
  const priority = s(b['priority']) || 'normal';
  const assignee = s(b['assignee_id']);
  const groupId = s(b['group_id']);
  const errors: string[] = [];
  if (!subject) errors.push('subject is required');
  if (subject.length > MAX_SUBJECT) errors.push(`subject is longer than ${MAX_SUBJECT} characters`);
  if (!text) errors.push('body is required');
  if (text.length > MAX_BODY) errors.push(`body is longer than ${MAX_BODY} characters`);
  if (!EMAIL_RE.test(email)) errors.push('requester.email must be a valid email');
  if (!isPriority(priority)) errors.push('priority must be one of low, normal, high, urgent');
  if (b['tags'] !== undefined && !Array.isArray(b['tags'])) errors.push('tags must be an array of strings');
  const files = apiFiles(b['attachments']);
  if (typeof files === 'string') errors.push(files);
  const ws = c.get('ws');
  if (assignee && !assignable(await listMembers(ws)).some((m) => m.id === assignee)) errors.push('assignee_id is not a member of this workspace');
  if (groupId && !(await groupExists(ws, groupId))) errors.push('group_id is not a group of this workspace');
  const fieldDefs = await listFields(ws);
  const fi = fieldInputFromApi(b['fields'], fieldDefs);
  if ('error' in fi) errors.push(fi.error);
  else for (const f of fieldDefs) if (f.id in fi.input) { const r = normalizeValue(f, fi.input[f.id]); if ('error' in r) errors.push(r.error); }
  if (errors.length) return apiError(c, 422, 'validation_failed', errors.join('; '));
  const { ticket } = await createTicket(depsFrom(c), ws, c.get('workspace'), {
    subject,
    body: text,
    channel: 'api',
    contact: { email, name: s(req['name']) || null, phone: s(req['phone']) || null },
    priority: priority as TicketRow['priority'],
    tags: normTags(Array.isArray(b['tags']) ? b['tags'].filter((x): x is string => typeof x === 'string') : []),
    assigneeId: assignee || null,
    ...(groupId ? { groupId } : {}),
    actor: actor(c),
    acknowledge: b['notify_requester'] === true,
    ...('input' in fi ? { fields: { input: fi.input, defs: fieldDefs } } : {}),
    attachments: typeof files === 'string' ? [] : files,
  });
  return c.json({ data: await fullTicket(ws, ticket) }, 201);
});

api.get('/tickets/:number', async (c) => {
  const t = await ticketOr404(c);
  if (!t) return apiError(c, 404, 'not_found', 'No such ticket.');
  const ws = c.get('ws');
  const messages = await ws.all<MessageRow>('SELECT * FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at, rowid', t.id);
  return c.json({ data: { ...(await fullTicket(ws, t)), messages: await withAttachments(ws, messages, t.id) } });
});

api.post('/tickets/:number/messages', async (c) => {
  const t = await ticketOr404(c);
  if (!t) return apiError(c, 404, 'not_found', 'No such ticket.');
  const b = await body(c);
  if (!b) return apiError(c, 400, 'invalid_json', 'Body must be a JSON object.');
  const text = s(b['body']);
  const author = s(b['author']) || 'agent';
  if (!text) return apiError(c, 422, 'validation_failed', 'body is required');
  if (text.length > MAX_BODY) return apiError(c, 422, 'validation_failed', `body is longer than ${MAX_BODY} characters`);
  if (author !== 'agent' && author !== 'requester') return apiError(c, 422, 'validation_failed', 'author must be "agent" or "requester"');
  const files = apiFiles(b['attachments']);
  if (typeof files === 'string') return apiError(c, 422, 'validation_failed', files);
  const isPublic = b['public'] !== false;
  const ws = c.get('ws');
  const contact = author === 'requester' ? await getContact(ws, t.contact_id) : null;
  const r = await addMessage(depsFrom(c), ws, c.get('workspace'), t, {
    body: text,
    public: author === 'requester' ? true : isPublic,
    authorType: author === 'requester' ? 'contact' : 'agent',
    actor: author === 'requester' ? { type: 'contact', id: contact?.id ?? null, name: contact?.name ?? contact?.email ?? 'Requester' } : actor(c),
    attachments: files,
  });
  const [withFiles] = await withAttachments(ws, [r.message], t.id);
  return c.json({ data: withFiles }, 201);
});

api.patch('/tickets/:number', async (c) => {
  const t = await ticketOr404(c);
  if (!t) return apiError(c, 404, 'not_found', 'No such ticket.');
  const b = await body(c);
  if (!b) return apiError(c, 400, 'invalid_json', 'Body must be a JSON object.');
  const changes: TicketChanges = {};
  const errors: string[] = [];
  if (b['status'] !== undefined) {
    if (isStatus(b['status'])) changes.status = b['status'];
    else errors.push('status must be one of new, open, pending, on_hold, solved, closed');
  }
  if (b['priority'] !== undefined) {
    if (isPriority(b['priority'])) changes.priority = b['priority'];
    else errors.push('priority must be one of low, normal, high, urgent');
  }
  const ws = c.get('ws');
  if (b['assignee_id'] !== undefined) {
    const a = b['assignee_id'];
    if (a === null || a === '') changes.assigneeId = null;
    else if (typeof a === 'string' && assignable(await listMembers(ws)).some((m) => m.id === a)) changes.assigneeId = a;
    else errors.push('assignee_id is not a member of this workspace');
  }
  if (b['group_id'] !== undefined) {
    const g = b['group_id'];
    if (g === null || g === '') changes.groupId = null;
    else if (typeof g === 'string' && (await groupExists(ws, g))) changes.groupId = g;
    else errors.push('group_id is not a group of this workspace');
  }
  if (b['tags'] !== undefined) {
    if (Array.isArray(b['tags'])) changes.tags = normTags(b['tags'].filter((x): x is string => typeof x === 'string'));
    else errors.push('tags must be an array of strings');
  }
  if (b['subject'] !== undefined) {
    if (typeof b['subject'] === 'string' && b['subject'].trim()) changes.subject = b['subject'];
    else errors.push('subject must be a non-empty string');
  }
  const fieldDefs = await listFields(ws);
  const fi = fieldInputFromApi(b['fields'], fieldDefs);
  if ('error' in fi) errors.push(fi.error);
  else for (const f of fieldDefs) if (f.id in fi.input) { const r = normalizeValue(f, fi.input[f.id]); if ('error' in r) errors.push(r.error); }
  if (errors.length) return apiError(c, 422, 'validation_failed', errors.join('; '));
  const fieldsBefore = 'input' in fi && Object.keys(fi.input).length ? await fieldValues(ws, t.id) : null;
  if ('input' in fi) await saveFieldValues(ws, t.id, fi.input, fieldDefs, actor(c));
  const next = await updateTicket(depsFrom(c), ws, c.get('workspace'), t, changes, actor(c));
  // Field edges are checked separately (updateTicket only saw the other changes).
  if (fieldsBefore) await runRules(depsFrom(c), ws, c.get('workspace'), next, 'updated', null, { ticket: next, fields: fieldsBefore });
  return c.json({ data: await fullTicket(ws, next) });
});

// --- Team ----------------------------------------------------------------------

api.get('/members', async (c) => {
  const members = await listMembers(c.get('ws'));
  return c.json({ data: members.map((m) => ({ id: m.id, name: m.name, email: m.email, role: m.role, away: !!m.away })) });
});

api.get('/groups', async (c) => {
  const groups = await listGroupsWithMembers(c.get('ws'));
  const mode = (n: number) => (n === 2 ? 'least_busy' : n === 1 ? 'round_robin' : 'off');
  return c.json({ data: groups.map((g) => ({ id: g.id, name: g.name, auto_assign: mode(g.round_robin), member_ids: g.member_ids })) });
});

// --- Contacts ------------------------------------------------------------------

function contactJson(c: { id: string; name: string | null; email: string | null; phone: string | null; created_at: number }) {
  return { id: c.id, name: c.name, email: c.email, phone: c.phone, created_at: new Date(c.created_at).toISOString() };
}

function likeTerm(v: string): string {
  return '%' + v.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
}

api.get('/contacts', async (c) => {
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const page = Math.min(Math.max(parseInt(c.req.query('page') ?? '1', 10) || 1, 1), 1000);
  const perPage = Math.min(Math.max(parseInt(c.req.query('per_page') ?? '25', 10) || 25, 1), 100);
  const rows = await c.get('ws').all<{ id: string; name: string | null; email: string | null; phone: string | null; created_at: number }>(
    `SELECT id, name, email, phone, created_at FROM contacts WHERE workspace_id = ?1
       AND (?2 = '' OR name LIKE ?3 ESCAPE '\\' OR email LIKE ?3 ESCAPE '\\')
     ORDER BY created_at DESC LIMIT ?4 OFFSET ?5`,
    q,
    likeTerm(q),
    perPage + 1,
    (page - 1) * perPage,
  );
  return c.json({ data: rows.slice(0, perPage).map(contactJson), page, per_page: perPage, has_more: rows.length > perPage });
});

api.get('/contacts/:id', async (c) => {
  const ws = c.get('ws');
  const contact = await ws.first<{ id: string; name: string | null; email: string | null; phone: string | null; created_at: number }>(
    'SELECT id, name, email, phone, created_at FROM contacts WHERE workspace_id = ?1 AND id = ?2',
    c.req.param('id'),
  );
  if (!contact) return apiError(c, 404, 'not_found', 'Contact not found.');
  const tickets = await ws.all<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at DESC LIMIT 100', contact.id);
  return c.json({ data: { ...contactJson(contact), tickets: tickets.map((t) => ticketJson(t)) } });
});

// --- Help center articles -------------------------------------------------------

interface ArticleApiRow {
  id: string;
  slug: string;
  title: string;
  body: string;
  category: string | null;
  published: number;
  updated_at: number;
}

function articleJson(a: ArticleApiRow, origin: string, slug: string) {
  return {
    id: a.id,
    slug: a.slug,
    title: a.title,
    category: a.category,
    published: !!a.published,
    body_markdown: a.body,
    url: a.published ? `${origin}/w/${slug}/kb/${a.slug}` : null,
    updated_at: new Date(a.updated_at).toISOString(),
  };
}

api.get('/articles', async (c) => {
  const published = c.req.query('published');
  const rows = await c.get('ws').all<ArticleApiRow>(
    `SELECT id, slug, title, body, category, published, updated_at FROM articles WHERE workspace_id = ?1
       AND (?2 = '' OR published = ?3) ORDER BY category, title LIMIT 500`,
    published === 'true' || published === 'false' ? published : '',
    published === 'true' ? 1 : 0,
  );
  const origin = new URL(c.req.url).origin;
  return c.json({ data: rows.map((a) => articleJson(a, origin, c.get('workspace').slug)) });
});

api.get('/articles/:id', async (c) => {
  const a = await c.get('ws').first<ArticleApiRow>(
    'SELECT id, slug, title, body, category, published, updated_at FROM articles WHERE workspace_id = ?1 AND (id = ?2 OR slug = ?2)',
    c.req.param('id'),
  );
  if (!a) return apiError(c, 404, 'not_found', 'Article not found.');
  return c.json({ data: articleJson(a, new URL(c.req.url).origin, c.get('workspace').slug) });
});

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
