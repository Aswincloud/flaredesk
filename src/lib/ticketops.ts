import type { Actor } from './audit';
import type { WorkspaceRow, Deps } from './context';
import { assignable, listMembers, isCollaborator, type Role } from './context';
import type { Scoped } from './db';
import { MAX_FILES } from './http';
import { fieldInputFromApi, fieldsJson, fieldValues, listFields, normalizeValue, saveFieldValues } from './fields';
import { runRules } from './rules';
import { groupExists, listGroupsWithMembers } from './groups';
import { listTickets, normalizeFilter } from './search';
import { EMAIL_RE, normEmail } from './text';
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
} from './tickets';

// Ticket operations shared by the REST API (routes/api.ts) and the MCP endpoint. They
// take an explicit context instead of a Hono request so each caller supplies its own
// actor, and return plain data or an OpError the caller maps to its transport.

export interface OpError {
  status: 400 | 403 | 404 | 422;
  code: string;
  message: string;
}
export type OpResult<T> = { data: T } | { error: OpError };

export interface OpCtx {
  deps: Deps;
  ws: Scoped;
  workspace: WorkspaceRow;
  actor: Actor;
  /** Acting member id; null for REST keys, which belong to the workspace. */
  me: string | null;
  /** Request origin used for article URLs. */
  origin: string;
  /** Role of the acting member; unset for REST keys, which belong to the workspace. */
  role?: Role;
}

const fail = (status: OpError['status'], code: string, message: string): { error: OpError } => ({ error: { status, code, message } });
const invalid = (message: string) => fail(422, 'validation_failed', message);
const notFound = (message: string) => fail(404, 'not_found', message);

export const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * `attachments: [{ filename, content_type, content_base64 }]` → files, or an
 * error. Same limits as the UI: 10 files, 10 MB each (decoded).
 */
export function apiFiles(raw: unknown): FileInput[] | string {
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

export async function withAttachments(ws: Scoped, messages: MessageRow[], ticketId: string) {
  const files = await ws.all<{ id: string; message_id: string | null; filename: string; content_type: string; size: number }>(
    'SELECT id, message_id, filename, content_type, size FROM attachments WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at',
    ticketId,
  );
  return messages.map((m) => ({
    ...messageJson(m),
    attachments: files.filter((f) => f.message_id === m.id).map((f) => ({ id: f.id, filename: f.filename, content_type: f.content_type, size: f.size })),
  }));
}

export async function fullTicket(ws: Scoped, t: TicketRow) {
  const [tags, contact, fields] = await Promise.all([ticketTags(ws, t.id), getContact(ws, t.contact_id), fieldsJson(ws, t.id)]);
  return { ...ticketJson(t, tags), fields, requester: contact ? { id: contact.id, name: contact.name, email: contact.email } : null };
}

export function contactJson(c: { id: string; name: string | null; email: string | null; phone: string | null; created_at: number }) {
  return { id: c.id, name: c.name, email: c.email, phone: c.phone, created_at: new Date(c.created_at).toISOString() };
}

export function likeTerm(v: string): string {
  return '%' + v.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
}

interface ArticleApiRow {
  id: string;
  slug: string;
  title: string;
  body: string;
  category: string | null;
  published: number;
  updated_at: number;
}

export function articleJson(a: ArticleApiRow, origin: string, slug: string) {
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


/** Looks a ticket up by its public number; non-numeric or oversized input is simply not found. */
export async function ticketByNumber(ws: Scoped, n: string): Promise<TicketRow | null> {
  return /^\d{1,9}$/.test(n) ? getTicket(ws, Number(n)) : null;
}

/** Lists tickets. `assignee=me` resolves to the acting member (none for REST keys). */
export async function listTicketsOp(ctx: OpCtx, q: Record<string, string | undefined>) {
  const perPage = Math.min(Math.max(parseInt(q['per_page'] ?? '25', 10) || 25, 1), 100);
  const f = normalizeFilter({ ...q, assignee: q['assignee'] === 'me' ? (ctx.me ?? '') : q['assignee'] });
  // `me` also feeds the `is:mine` / `assignee:me` search operators; '' matches nothing for REST keys.
  const { rows, hasMore } = await listTickets(ctx.ws, f, ctx.me ?? '', perPage);
  const data = await Promise.all(rows.map(async (t) => ticketJson(t, await ticketTags(ctx.ws, t.id))));
  return { data, page: f.page, per_page: perPage, has_more: hasMore };
}

/** Full ticket with its messages. */
export async function getTicketOp(ctx: OpCtx, number: string): Promise<OpResult<unknown>> {
  const t = await ticketByNumber(ctx.ws, number);
  if (!t) return notFound('No such ticket.');
  const messages = await ctx.ws.all<MessageRow>('SELECT * FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at, rowid', t.id);
  return { data: { ...(await fullTicket(ctx.ws, t)), messages: await withAttachments(ctx.ws, messages, t.id) } };
}

/**
 * Creates a ticket. `attachments: false` for callers that cannot carry files (MCP).
 * `asAgent` credits the first message to the acting member, as when an agent opens a
 * ticket in the UI; REST keeps recording it as the requester's.
 */
export async function createTicketOp(ctx: OpCtx, b: Record<string, unknown>, opts: { attachments: boolean; asAgent?: boolean }): Promise<OpResult<unknown>> {
  const { ws } = ctx;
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
  const files = !opts.attachments && b['attachments'] !== undefined ? 'attachments are not supported here' : apiFiles(b['attachments']);
  if (typeof files === 'string') errors.push(files);
  if (assignee && !assignable(await listMembers(ws)).some((m) => m.id === assignee)) errors.push('assignee_id is not a member of this workspace');
  if (groupId && !(await groupExists(ws, groupId))) errors.push('group_id is not a group of this workspace');
  const fieldDefs = await listFields(ws);
  const fi = fieldInputFromApi(b['fields'], fieldDefs);
  if ('error' in fi) errors.push(fi.error);
  else for (const f of fieldDefs) if (f.id in fi.input) { const r = normalizeValue(f, fi.input[f.id]); if ('error' in r) errors.push(r.error); }
  if (errors.length) return invalid(errors.join('; '));
  const { ticket } = await createTicket(ctx.deps, ws, ctx.workspace, {
    subject,
    body: text,
    channel: 'api',
    contact: { email, name: s(req['name']) || null, phone: s(req['phone']) || null },
    priority: priority as TicketRow['priority'],
    tags: normTags(Array.isArray(b['tags']) ? b['tags'].filter((x): x is string => typeof x === 'string') : []),
    assigneeId: assignee || null,
    ...(groupId ? { groupId } : {}),
    actor: ctx.actor,
    // A teammate typed the address, as in the UI's new-ticket form, so it counts as verified.
    ...(opts.asAgent ? { authorType: 'agent' as const, requesterVerified: true } : {}),
    acknowledge: b['notify_requester'] === true,
    ...('input' in fi ? { fields: { input: fi.input, defs: fieldDefs } } : {}),
    attachments: typeof files === 'string' ? [] : files,
  });
  return { data: await fullTicket(ws, ticket) };
}

/** Adds a reply or note. `allowRequester` lets REST keys post as the requester; MCP posts as the member only. */
export async function addMessageOp(
  ctx: OpCtx,
  number: string,
  b: Record<string, unknown>,
  opts: { attachments: boolean; allowRequester: boolean },
): Promise<OpResult<unknown>> {
  const { ws } = ctx;
  const t = await ticketByNumber(ws, number);
  if (!t) return notFound('No such ticket.');
  const text = s(b['body']);
  const author = s(b['author']) || 'agent';
  if (!text) return invalid('body is required');
  if (text.length > MAX_BODY) return invalid(`body is longer than ${MAX_BODY} characters`);
  if (author !== 'agent' && author !== 'requester') return invalid('author must be "agent" or "requester"');
  if (author === 'requester' && !opts.allowRequester) return invalid('author "requester" is not supported here');
  if (!opts.attachments && b['attachments'] !== undefined) return invalid('attachments are not supported here');
  const files = apiFiles(b['attachments']);
  if (typeof files === 'string') return invalid(files);
  const isPublic = b['public'] !== false;
  const contact = author === 'requester' ? await getContact(ws, t.contact_id) : null;
  const r = await addMessage(ctx.deps, ws, ctx.workspace, t, {
    body: text,
    public: author === 'requester' ? true : isPublic,
    authorType: author === 'requester' ? 'contact' : 'agent',
    actor: author === 'requester' ? { type: 'contact', id: contact?.id ?? null, name: contact?.name ?? contact?.email ?? 'Requester' } : ctx.actor,
    attachments: files,
  });
  const [withFiles] = await withAttachments(ws, [r.message], t.id);
  return { data: withFiles };
}

/** Updates status, priority, assignee, group, tags, subject and custom fields. `assignee_id: "me"` means the acting member. */
export async function updateTicketOp(ctx: OpCtx, number: string, b: Record<string, unknown>): Promise<OpResult<unknown>> {
  const { ws } = ctx;
  const t = await ticketByNumber(ws, number);
  if (!t) return notFound('No such ticket.');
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
  if (b['assignee_id'] !== undefined) {
    const a = b['assignee_id'] === 'me' && ctx.me ? ctx.me : b['assignee_id'];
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
  if (errors.length) return invalid(errors.join('; '));
  const fieldsBefore = 'input' in fi && Object.keys(fi.input).length ? await fieldValues(ws, t.id) : null;
  if ('input' in fi) await saveFieldValues(ws, t.id, fi.input, fieldDefs, ctx.actor);
  const next = await updateTicket(ctx.deps, ws, ctx.workspace, t, changes, ctx.actor);
  // Field edges are checked separately (updateTicket only saw the other changes).
  if (fieldsBefore) await runRules(ctx.deps, ws, ctx.workspace, next, 'updated', null, { ticket: next, fields: fieldsBefore });
  return { data: await fullTicket(ws, next) };
}

export async function listMembersOp(ctx: OpCtx): Promise<unknown[]> {
  const members = await listMembers(ctx.ws);
  // The ticket pickers show collaborators names only, so MCP keeps teammate emails from them too.
  const hideEmail = ctx.role !== undefined && isCollaborator(ctx.role);
  return members.map((m) => ({ id: m.id, name: m.name, ...(hideEmail ? {} : { email: m.email }), role: m.role, away: !!m.away }));
}

export async function listGroupsOp(ctx: OpCtx): Promise<unknown[]> {
  const groups = await listGroupsWithMembers(ctx.ws);
  const mode = (n: number) => (n === 2 ? 'least_busy' : n === 1 ? 'round_robin' : 'off');
  return groups.map((g) => ({ id: g.id, name: g.name, auto_assign: mode(g.round_robin), member_ids: g.member_ids }));
}

type ContactRow = { id: string; name: string | null; email: string | null; phone: string | null; created_at: number };

export async function searchContactsOp(ctx: OpCtx, query: { q?: string; page?: string; per_page?: string }) {
  const q = (query.q ?? '').trim().slice(0, 100);
  const page = Math.min(Math.max(parseInt(query.page ?? '1', 10) || 1, 1), 1000);
  const perPage = Math.min(Math.max(parseInt(query.per_page ?? '25', 10) || 25, 1), 100);
  const rows = await ctx.ws.all<ContactRow>(
    `SELECT id, name, email, phone, created_at FROM contacts WHERE workspace_id = ?1
       AND (?2 = '' OR name LIKE ?3 ESCAPE '\\' OR email LIKE ?3 ESCAPE '\\')
     ORDER BY created_at DESC LIMIT ?4 OFFSET ?5`,
    q,
    likeTerm(q),
    perPage + 1,
    (page - 1) * perPage,
  );
  return { data: rows.slice(0, perPage).map(contactJson), page, per_page: perPage, has_more: rows.length > perPage };
}

export async function getContactOp(ctx: OpCtx, id: string): Promise<OpResult<unknown>> {
  const contact = await ctx.ws.first<ContactRow>('SELECT id, name, email, phone, created_at FROM contacts WHERE workspace_id = ?1 AND id = ?2', id);
  if (!contact) return notFound('Contact not found.');
  const tickets = await ctx.ws.all<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at DESC LIMIT 100', contact.id);
  return { data: { ...contactJson(contact), tickets: tickets.map((t) => ticketJson(t)) } };
}

export async function listArticlesOp(ctx: OpCtx, published?: string): Promise<unknown[]> {
  const rows = await ctx.ws.all<ArticleApiRow>(
    `SELECT id, slug, title, body, category, published, updated_at FROM articles WHERE workspace_id = ?1
       AND (?2 = '' OR published = ?3) ORDER BY category, title LIMIT 500`,
    published === 'true' || published === 'false' ? published : '',
    published === 'true' ? 1 : 0,
  );
  return rows.map((a) => articleJson(a, ctx.origin, ctx.workspace.slug));
}

export async function getArticleOp(ctx: OpCtx, idOrSlug: string): Promise<OpResult<unknown>> {
  const a = await ctx.ws.first<ArticleApiRow>(
    'SELECT id, slug, title, body, category, published, updated_at FROM articles WHERE workspace_id = ?1 AND (id = ?2 OR slug = ?2)',
    idOrSlug,
  );
  if (!a) return notFound('Article not found.');
  return { data: articleJson(a, ctx.origin, ctx.workspace.slug) };
}
