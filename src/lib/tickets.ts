import type { Env } from '../env';
import { type Actor, auditStmt, SYSTEM } from './audit';
import type { Deps, WorkspaceRow } from './context';
import { newId, now, type Scoped } from './db';
import { publish } from './hub';
import { sendMail } from './mailer';
import { createPortalToken, portalUrl } from './portal';
import { rateLimit } from './ratelimit';
import { groupExists, nextRoundRobin } from './groups';
import { addBusinessMinutes, isOpenAt, nextOpening, parseSchedule, type Schedule } from './hours';
import { mentionedMembers, notificationStmt, wantsEmail, type NotificationKind } from './notify';
import { fieldsJson, saveFieldValues, type FieldRow } from './fields';
import { greeting, t as i18n } from './i18n';
import { normEmail, textToHtml, truncate } from './text';
import { emitWebhook } from './webhooks';

export const STATUSES = ['new', 'open', 'pending', 'on_hold', 'solved', 'closed'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const CHANNELS = ['email', 'web', 'api', 'chatwoot'] as const;
export type Status = (typeof STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type Channel = (typeof CHANNELS)[number];

export const isStatus = (s: unknown): s is Status => STATUSES.includes(s as Status);
export const isPriority = (s: unknown): s is Priority => PRIORITIES.includes(s as Priority);

/** Auto-acknowledgements one address may receive per workspace per hour. */
export const MAX_ACKS_PER_HOUR = 5;
export const MAX_SUBJECT = 250;
export const MAX_BODY = 100_000;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface TicketRow {
  id: string;
  /** 1 once the requester sent authenticated mail on this ticket. */
  requester_verified?: number;
  workspace_id: string;
  number: number;
  subject: string;
  status: Status;
  priority: Priority;
  assignee_id: string | null;
  group_id: string | null;
  contact_id: string | null;
  channel: Channel;
  external_ref: string | null;
  external_url: string | null;
  first_response_due_at: number | null;
  resolution_due_at: number | null;
  /** Set while pending/on hold: the resolution clock is stopped. */
  sla_paused_at?: number | null;
  /** Total paused time already credited to resolution_due_at. */
  sla_paused_ms?: number;
  first_responded_at: number | null;
  solved_at: number | null;
  sla_breached_at: number | null;
  /** Parked until this time (pending); the cron reopens it. */
  snoozed_until?: number | null;
  created_at: number;
  updated_at: number;
}

export interface MessageRow {
  id: string;
  ticket_id: string;
  author_type: 'agent' | 'contact' | 'system';
  author_id: string | null;
  author_name: string | null;
  public: number;
  body_text: string;
  body_html: string | null;
  email_message_id: string | null;
  created_at: number;
}

export interface ContactRow {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  created_at: number;
  /** Internal notes for agents. */
  notes?: string | null;
  organization_id?: string | null;
}

export interface FileInput {
  filename: string;
  contentType: string;
  data: ArrayBuffer | Uint8Array;
}

// ---------------------------------------------------------------- helpers

export function normTags(input: string | string[] | null | undefined): string[] {
  const list = Array.isArray(input) ? input : (input ?? '').split(',');
  const out = new Set<string>();
  for (const raw of list) {
    const t = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9 _-]/g, '')
      .replace(/\s+/g, '-')
      .slice(0, 30);
    if (t) out.add(t);
    if (out.size >= 20) break;
  }
  return [...out];
}

export function mailDomain(env: Env): string {
  return env.INBOUND_DOMAIN || 'example.com';
}

export function inboundAddress(env: Env, w: WorkspaceRow): string {
  return w.inbound_address || `${w.slug}@${mailDomain(env)}`;
}

/** Plus-address that routes replies straight to one ticket. */
export function ticketReplyAddress(env: Env, w: WorkspaceRow, number: number): string {
  const [local, domain] = inboundAddress(env, w).split('@');
  return `${local}+${number}@${domain}`;
}

export function fromAddress(env: Env, w: WorkspaceRow): string {
  const addr = w.email_from || env.EMAIL_FROM || inboundAddress(env, w);
  const name = w.name.replace(/["\r\n<>]/g, '');
  return `"${name}" <${addr}>`;
}

export function ticketSubject(t: Pick<TicketRow, 'number' | 'subject'>): string {
  return `[#${t.number}] ${t.subject.replace(/^\s*\[#\d+\]\s*/, '')}`;
}

export async function getTicket(ws: Scoped, number: number): Promise<TicketRow | null> {
  if (!Number.isSafeInteger(number)) return null;
  return ws.first<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND number = ?2', number);
}

export async function getTicketById(ws: Scoped, id: string): Promise<TicketRow | null> {
  return ws.first<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND id = ?2', id);
}

export async function ticketTags(ws: Scoped, ticketId: string): Promise<string[]> {
  const rows = await ws.all<{ tag: string }>('SELECT tag FROM ticket_tags WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY tag', ticketId);
  return rows.map((r) => r.tag);
}

export async function getContact(ws: Scoped, id: string | null): Promise<ContactRow | null> {
  if (!id) return null;
  return ws.first<ContactRow>('SELECT id, name, email, phone, created_at, notes, organization_id FROM contacts WHERE workspace_id = ?1 AND id = ?2', id);
}

export async function upsertContact(ws: Scoped, c: { email?: string | null; name?: string | null; phone?: string | null }): Promise<ContactRow> {
  const email = normEmail(c.email) || null;
  const name = c.name?.trim().slice(0, 200) || null;
  const phone = c.phone?.trim().slice(0, 50) || null;
  if (email) {
    const existing = await ws.first<ContactRow>('SELECT id, name, email, phone, created_at FROM contacts WHERE workspace_id = ?1 AND email = ?2', email);
    if (existing) {
      // Fill in blanks, never overwrite what an agent may have corrected.
      if ((!existing.name && name) || (!existing.phone && phone)) {
        await ws.run('UPDATE contacts SET name = COALESCE(name, ?2), phone = COALESCE(phone, ?3) WHERE workspace_id = ?1 AND id = ?4', name, phone, existing.id);
        return { ...existing, name: existing.name ?? name, phone: existing.phone ?? phone };
      }
      return existing;
    }
  }
  const row: ContactRow = { id: newId(), name, email, phone, created_at: now() };
  // New people join their company's organization by email domain.
  const { orgForEmail } = await import('./orgs');
  // Two first messages from a new address can arrive together (one mail to two
  // routed addresses, a double-submitted form): the loser of that race must
  // use the winner's row instead of failing on the unique (workspace, email).
  const res = await ws.run(
    'INSERT INTO contacts (workspace_id, id, name, email, phone, created_at, organization_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (workspace_id, email) DO NOTHING',
    row.id,
    row.name,
    row.email,
    row.phone,
    row.created_at,
    await orgForEmail(ws, email),
  );
  if (!res.meta.changes && email) {
    const winner = await ws.first<ContactRow>('SELECT id, name, email, phone, created_at FROM contacts WHERE workspace_id = ?1 AND email = ?2', email);
    if (winner) return winner;
  }
  return row;
}

/** Allowed per-organization SLA scales, in percent of the standard targets. */
export const ORG_SLA_PERCENTS = [25, 50, 75] as const;

/** The requester organization's SLA scale (percent), or 100 for standard targets. */
export async function slaPercentFor(ws: Scoped, contactId: string | null): Promise<number> {
  if (!contactId) return 100;
  const r = await ws.first<{ sla_percent: number | null }>(
    'SELECT o.sla_percent FROM contacts c JOIN organizations o ON o.workspace_id = c.workspace_id AND o.id = c.organization_id WHERE c.workspace_id = ?1 AND c.id = ?2',
    contactId,
  );
  const pct = r?.sla_percent ?? 100;
  return pct >= 1 && pct <= 100 ? pct : 100;
}

export async function slaTargets(ws: Scoped, priority: Priority, from: number, schedule: Schedule | null = null, percent = 100): Promise<{ fr: number | null; res: number | null }> {
  const p = await ws.first<{ first_response_minutes: number; resolution_minutes: number }>(
    'SELECT first_response_minutes, resolution_minutes FROM sla_policies WHERE workspace_id = ?1 AND priority = ?2',
    priority,
  );
  if (!p) return { fr: null, res: null };
  // With business hours, targets count only open time (e.g. 8h = one working day).
  // Organizations on a faster SLA get a fraction of every target (at least a minute).
  const add = (min: number) => {
    const m = percent === 100 ? min : Math.max(1, Math.round((min * percent) / 100));
    return schedule ? addBusinessMinutes(from, m, schedule) : from + m * 60_000;
  };
  return {
    fr: p.first_response_minutes > 0 ? add(p.first_response_minutes) : null,
    res: p.resolution_minutes > 0 ? add(p.resolution_minutes) : null,
  };
}

export type SlaState = { kind: 'none' } | { kind: 'due' | 'overdue'; which: 'first response' | 'resolution'; at: number };

const PAUSED_STATUSES = new Set(['pending', 'on_hold']);

/**
 * Resolution-clock bookkeeping for a status change. Waiting on the customer
 * (pending) or a third party (on hold) stops the clock; leaving that state
 * pushes the target out by the time spent waiting. The first-response
 * clock never pauses: a reply is owed either way.
 */
export function slaPause(
  t: Pick<TicketRow, 'sla_paused_at' | 'resolution_due_at' | 'sla_paused_ms'>,
  nextStatus: string,
  at: number,
): { sla_paused_at: number | null; resolution_due_at: number | null; sla_paused_ms: number } {
  const pausedAt = t.sla_paused_at ?? null;
  const total = t.sla_paused_ms ?? 0;
  if (PAUSED_STATUSES.has(nextStatus)) return { sla_paused_at: pausedAt ?? at, resolution_due_at: t.resolution_due_at, sla_paused_ms: total };
  if (pausedAt !== null) {
    const waited = Math.max(0, at - pausedAt);
    return { sla_paused_at: null, resolution_due_at: t.resolution_due_at ? t.resolution_due_at + waited : null, sla_paused_ms: total + waited };
  }
  return { sla_paused_at: null, resolution_due_at: t.resolution_due_at, sla_paused_ms: total };
}

/** The SLA target that matters right now for a ticket, if any. */
export function slaState(t: Pick<TicketRow, 'status' | 'first_response_due_at' | 'resolution_due_at' | 'first_responded_at' | 'sla_paused_at'>, at = now()): SlaState {
  if (t.status === 'solved' || t.status === 'closed') return { kind: 'none' };
  // A first response target is irrelevant once someone has replied; the
  // resolution target is on hold while the ticket waits on someone else.
  const target =
    !t.first_responded_at && t.first_response_due_at
      ? { which: 'first response' as const, at: t.first_response_due_at }
      : t.resolution_due_at && !t.sla_paused_at
        ? { which: 'resolution' as const, at: t.resolution_due_at }
        : null;
  if (!target) return { kind: 'none' };
  return { kind: target.at < at ? 'overdue' : 'due', ...target };
}

export async function nextTicketNumber(ws: Scoped): Promise<number> {
  // Single statement, so concurrent creates can't get the same number.
  const r = await ws.first<{ ticket_seq: number }>('UPDATE workspaces SET ticket_seq = ticket_seq + 1 WHERE workspace_id = ?1 RETURNING ticket_seq');
  if (!r) throw new Error('workspace missing');
  return r.ticket_seq;
}

export function ticketJson(t: TicketRow, tags: string[] = []) {
  return {
    id: t.id,
    number: t.number,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    channel: t.channel,
    assignee_id: t.assignee_id,
    group_id: t.group_id ?? null,
    contact_id: t.contact_id,
    tags,
    external_url: t.external_url,
    first_response_due_at: iso(t.first_response_due_at),
    resolution_due_at: iso(t.resolution_due_at),
    first_responded_at: iso(t.first_responded_at),
    solved_at: iso(t.solved_at),
    created_at: iso(t.created_at),
    updated_at: iso(t.updated_at),
  };
}

export function messageJson(m: MessageRow) {
  return {
    id: m.id,
    author_type: m.author_type,
    author_name: m.author_name,
    public: !!m.public,
    body: m.body_text,
    created_at: iso(m.created_at),
  };
}

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

// ------------------------------------------------------------ attachments

const INLINE_SAFE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);

/** Content type we are willing to serve back; anything else becomes a download blob. */
export function safeContentType(t: string): string {
  const base = t.split(';')[0]!.trim().toLowerCase();
  return INLINE_SAFE.has(base) ? base : 'application/octet-stream';
}

export function safeFilename(name: string): string {
  const n = name.replace(/[\\/\r\n\t"]/g, '_').replace(/[\x00-\x1f]/g, '').trim().slice(0, 150);
  return n || 'file';
}

async function storeAttachments(env: Env, ws: Scoped, ticketId: string, messageId: string, files: FileInput[]): Promise<D1PreparedStatement[]> {
  const stmts: D1PreparedStatement[] = [];
  for (const f of files) {
    const size = f.data.byteLength;
    if (size === 0 || size > MAX_ATTACHMENT_BYTES) continue;
    if (!env.FILES) {
      console.warn('R2 binding FILES missing; dropping attachment');
      continue;
    }
    const id = newId();
    const key = `${ws.workspaceId}/${ticketId}/${id}`;
    const contentType = safeContentType(f.contentType || 'application/octet-stream');
    await env.FILES.put(key, f.data, { httpMetadata: { contentType } });
    stmts.push(
      ws.prepare(
        `INSERT INTO attachments (workspace_id, id, ticket_id, message_id, r2_key, filename, content_type, size, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        id,
        ticketId,
        messageId,
        key,
        safeFilename(f.filename),
        contentType,
        size,
        now(),
      ),
    );
  }
  return stmts;
}

// ------------------------------------------------------------ side effects

async function announce(deps: Deps, ws: Scoped, event: 'ticket.created' | 'ticket.updated' | 'message.created', ticket: TicketRow, extra: Record<string, unknown> = {}) {
  deps.waitUntil(publish(deps.env, ws.workspaceId, { type: event, ticket: ticket.number }));
  const [tags, fields] = await Promise.all([ticketTags(ws, ticket.id), fieldsJson(ws, ticket.id)]);
  await emitWebhook(deps, ws, event, { ticket: { ...ticketJson(ticket, tags), fields }, ...extra });
}

export async function notifyAgent(deps: Deps, ws: Scoped, w: WorkspaceRow, userId: string, ticket: TicketRow, subject: string, text: string, kind: NotificationKind) {
  const u = await ws.first<{ email: string; email_off: string | null }>('SELECT email, email_off FROM users WHERE workspace_id = ?1 AND id = ?2', userId);
  if (!u) return;
  await notificationStmt(ws, userId, ticket.id, kind, `${subject} #${ticket.number}: ${text.split('\n')[0]}`).run();
  if (!wantsEmail(u.email_off, kind)) return;
  await sendMail(deps.env, ws, {
    to: u.email,
    from: fromAddress(deps.env, w),
    subject: `${subject} ${ticketSubject(ticket)}`,
    text: `${text}\n\n${deps.origin}/tickets/${ticket.number}\n`,
    ticketId: ticket.id,
  });
}

function messageIdFor(env: Env, id: string): string {
  return `<${id}@${mailDomain(env)}>`;
}

async function threadHeaders(ws: Scoped, ticketId: string): Promise<Record<string, string>> {
  const refs = await ws.all<{ email_message_id: string }>(
    `SELECT email_message_id FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND email_message_id IS NOT NULL
     ORDER BY created_at DESC LIMIT 10`,
    ticketId,
  );
  if (!refs.length) return {};
  const ids = refs.map((r) => r.email_message_id).reverse();
  return { 'In-Reply-To': ids[ids.length - 1]!, References: ids.join(' ') };
}

// ------------------------------------------------------------ create

export interface CreateTicketInput {
  subject: string;
  body: string;
  channel: Channel;
  contact: { email?: string | null; name?: string | null; phone?: string | null };
  priority?: Priority;
  tags?: string[];
  assigneeId?: string | null;
  /** Explicit group; defaults to the workspace's default group. */
  groupId?: string | null;
  externalRef?: string | null;
  externalUrl?: string | null;
  emailMessageId?: string | null;
  attachments?: FileInput[];
  actor: Actor;
  /** Message author; defaults to the contact. Agents creating tickets on someone's behalf pass 'agent'. */
  authorType?: 'agent' | 'contact';
  /** Send the auto-acknowledgement (subject to the workspace setting). */
  acknowledge?: boolean;
  /** Came from an auto-reply, bounce or list mail: rules must not answer it either. */
  automated?: boolean;
  /**
   * The requester's address needs no "unverified sender" warning: an agent
   * entered it, or the ticket continues one that was already verified.
   */
  requesterVerified?: boolean;
  /** First message is an internal note (e.g. a note split into its own ticket). */
  internal?: boolean;
  /** Custom field values (validated input keyed by field id), saved before rules run. */
  fields?: { input: Record<string, unknown>; defs: FieldRow[] };
}

export interface Created {
  ticket: TicketRow;
  message: MessageRow;
  contact: ContactRow;
}

export async function createTicket(deps: Deps, ws: Scoped, w: WorkspaceRow, input: CreateTicketInput): Promise<Created> {
  const contact = await upsertContact(ws, input.contact);
  const number = await nextTicketNumber(ws);
  const t = now();
  const priority = input.priority ?? 'normal';
  const due = await slaTargets(ws, priority, t, parseSchedule(w.business_hours), await slaPercentFor(ws, contact.id));
  let groupId = input.groupId !== undefined ? input.groupId : (w.default_group_id ?? null);
  if (groupId && !(await groupExists(ws, groupId))) groupId = null;
  // Round robin only fills an empty assignee; an explicit choice always wins.
  const assigneeId = input.assigneeId ?? (groupId ? await nextRoundRobin(ws, groupId) : null);
  const subject = truncate(input.subject.replace(/[\r\n]+/g, ' ').trim() || '(no subject)', MAX_SUBJECT);
  const body = truncate(input.body ?? '', MAX_BODY);
  const ticket: TicketRow = {
    id: newId(),
    workspace_id: ws.workspaceId,
    number,
    subject,
    status: 'new',
    priority,
    assignee_id: assigneeId,
    group_id: groupId,
    contact_id: contact.id,
    channel: input.channel,
    external_ref: input.externalRef ?? null,
    external_url: input.externalUrl ?? null,
    first_response_due_at: due.fr,
    resolution_due_at: due.res,
    first_responded_at: null,
    solved_at: null,
    sla_breached_at: null,
    created_at: t,
    updated_at: t,
    requester_verified: input.requesterVerified ? 1 : 0,
  };
  const authorType = input.authorType ?? 'contact';
  const message: MessageRow = {
    id: newId(),
    ticket_id: ticket.id,
    author_type: authorType,
    author_id: authorType === 'agent' ? (input.actor.id ?? null) : contact.id,
    author_name: authorType === 'agent' ? (input.actor.name ?? null) : (contact.name ?? contact.email),
    public: input.internal ? 0 : 1,
    body_text: body,
    body_html: textToHtml(body),
    email_message_id: input.emailMessageId ?? null,
    created_at: t,
  };
  const tags = normTags(input.tags);
  const stmts = [
    ws.prepare(
      `INSERT INTO tickets (workspace_id, id, number, subject, status, priority, assignee_id, contact_id, channel, external_ref, external_url,
         first_response_due_at, resolution_due_at, created_at, updated_at, group_id, requester_verified)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15, ?16)`,
      ticket.id,
      number,
      subject,
      ticket.status,
      priority,
      ticket.assignee_id,
      contact.id,
      ticket.channel,
      ticket.external_ref,
      ticket.external_url,
      ticket.first_response_due_at,
      ticket.resolution_due_at,
      t,
      groupId,
      input.requesterVerified ? 1 : 0,
    ),
    insertMessageStmt(ws, message),
    ...tags.flatMap((tag) => tagStmts(ws, ticket.id, tag)),
    auditStmt(ws, ticket.id, input.actor, 'ticket.created', `via ${ticket.channel}`),
  ];
  stmts.push(...(await storeAttachments(deps.env, ws, ticket.id, message.id, input.attachments ?? [])));
  await ws.batch(stmts);

  // From: on mail and the web form's email field are unauthenticated, so the
  // acknowledgement can be aimed at anyone, with a subject of the sender's
  // choosing. Capped per address so we can't be used to mail-bomb a third party.
  if (input.acknowledge && w.auto_ack && contact.email && (await rateLimit(deps.env.DB, w.id, `ack-to:${contact.email}`, MAX_ACKS_PER_HOUR, 3600_000))) {
    const token = await createPortalToken(ws, contact.id);
    // Outside business hours the workspace can say so (and when it reopens).
    const schedule = w.ack_closed_template ? parseSchedule(w.business_hours) : null;
    const closed = !!schedule && !isOpenAt(ticket.created_at, schedule);
    const ackText = closed ? w.ack_closed_template! : w.ack_template;
    const opens = schedule ? (nextOpening(ticket.created_at, schedule) ?? '') : '';
    await sendMail(deps.env, ws, {
      to: contact.email,
      from: fromAddress(deps.env, w),
      replyTo: ticketReplyAddress(deps.env, w, number),
      subject: ticketSubject(ticket),
      // The workspace's own text if it set one (placeholders filled, plain
      // text), else the default in the customer language. The portal link is
      // always appended so requesters can follow up.
      text: ackText
        ? `${fillAckTemplate(ackText, { name: contact.name, email: contact.email, number, subject: ticket.subject, workspace: w.name, opens })}\n\n` +
          `${i18n(w.locale, 'mail.ack_follow', { url: portalUrl(deps.origin, token) })}\n`
        : `${greeting(w.locale, contact.name)}\n\n` +
          `${i18n(w.locale, 'mail.ack', { workspace: w.name, number })}\n\n` +
          `${i18n(w.locale, 'mail.ack_follow', { url: portalUrl(deps.origin, token) })}\n`,
      ticketId: ticket.id,
      headers: { 'Message-ID': messageIdFor(deps.env, newId()), 'Auto-Submitted': 'auto-replied', ...(await threadHeaders(ws, ticket.id)) },
    });
  }
  if (ticket.assignee_id && ticket.assignee_id !== input.actor.id) {
    await notifyAgent(deps, ws, w, ticket.assignee_id, ticket, 'Assigned to you:', `Ticket #${number} was assigned to you.`, 'assigned');
  }
  if (input.fields) await saveFieldValues(ws, ticket.id, input.fields.input, input.fields.defs, null);
  await announce(deps, ws, 'ticket.created', ticket, { message: messageJson(message) });
  // Sample data and other system-made tickets are not news for the team chat.
  if (input.actor.type !== 'system') {
    const { notifyChat, ticketLink, chatEscape } = await import('./chat');
    notifyChat(deps, w, 'created', `:inbox_tray: New ticket ${ticketLink(deps, ticket.number, ticket.subject)} from ${chatEscape(contact.email ?? contact.name ?? 'unknown')} via ${ticket.channel}`);
  }
  let result = ticket;
  try {
    const { runRules } = await import('./rules');
    result = await runRules(deps, ws, w, ticket, 'created', body, undefined, { automated: !!input.automated });
  } catch (e) {
    // A broken rule must never lose an incoming ticket.
    console.warn('rules failed', e);
  }
  if (w.ai_triage && deps.env.AI) {
    const { triage } = await import('./ai');
    deps.waitUntil(triage(deps, ws, result, body).catch((e) => console.warn('ai triage failed', e)));
  }
  return { ticket: result, message, contact };
}

function insertMessageStmt(ws: Scoped, m: MessageRow): D1PreparedStatement {
  return ws.prepare(
    `INSERT INTO messages (workspace_id, id, ticket_id, author_type, author_id, author_name, public, body_text, body_html, email_message_id, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    m.id,
    m.ticket_id,
    m.author_type,
    m.author_id,
    m.author_name,
    m.public,
    m.body_text,
    m.body_html,
    m.email_message_id,
    m.created_at,
  );
}

function tagStmts(ws: Scoped, ticketId: string, tag: string): D1PreparedStatement[] {
  return [
    ws.prepare('INSERT OR IGNORE INTO tags (workspace_id, name) VALUES (?1, ?2)', tag),
    ws.prepare('INSERT OR IGNORE INTO ticket_tags (workspace_id, ticket_id, tag) VALUES (?1, ?2, ?3)', ticketId, tag),
  ];
}

// ------------------------------------------------------------ messages

export interface AddMessageInput {
  body: string;
  public: boolean;
  authorType: 'agent' | 'contact' | 'system';
  actor: Actor;
  emailMessageId?: string | null;
  attachments?: FileInput[];
  /** Skip emailing the requester (e.g. replies imported from Chatwoot). */
  silent?: boolean;
  /** A requester's message that needs no action ("ok, thanks"): don't reopen or wake the ticket for it. */
  keepStatus?: boolean;
}

export async function addMessage(deps: Deps, ws: Scoped, w: WorkspaceRow, ticket: TicketRow, input: AddMessageInput): Promise<{ message: MessageRow; ticket: TicketRow }> {
  const t = now();
  const body = truncate(input.body, MAX_BODY);
  const message: MessageRow = {
    id: newId(),
    ticket_id: ticket.id,
    author_type: input.authorType,
    author_id: input.actor.id ?? null,
    author_name: input.actor.name ?? null,
    public: input.public ? 1 : 0,
    body_text: body,
    body_html: textToHtml(body),
    email_message_id: input.emailMessageId ?? null,
    created_at: t,
  };
  const isAgentReply = input.authorType === 'agent' && input.public;
  // Automated public replies (rules) are mailed like an agent's but are not a first response.
  const mailsOut = isAgentReply || (input.authorType === 'system' && input.public);
  const updated: TicketRow = { ...ticket, updated_at: t };
  if (isAgentReply && !ticket.first_responded_at) updated.first_responded_at = t;
  if (isAgentReply && ticket.status === 'new') updated.status = 'open';
  // A customer writing back reopens whatever state the ticket was parked in.
  if (input.authorType === 'contact' && !input.keepStatus && ticket.status !== 'new' && ticket.status !== 'open') {
    updated.status = 'open';
    updated.solved_at = null;
  }
  // A requester writing back wakes a snoozed ticket.
  if (input.authorType === 'contact' && !input.keepStatus && ticket.snoozed_until) updated.snoozed_until = null;
  if (mailsOut && !input.silent) {
    // Pre-assign the Message-ID so the customer's reply threads back to us.
    message.email_message_id = messageIdFor(deps.env, message.id);
  }
  const stmts = [
    insertMessageStmt(ws, message),
    ws.prepare(
      // Only clear the snooze on purpose; never write back a possibly stale value.
      // Likewise with keepStatus (?8): an agent may have changed the status since we read it.
      'UPDATE tickets SET updated_at = ?2, first_responded_at = ?3, status = CASE WHEN ?8 = 1 THEN status ELSE ?4 END, solved_at = CASE WHEN ?8 = 1 THEN solved_at ELSE ?5 END, snoozed_until = CASE WHEN ?7 = 1 THEN NULL ELSE snoozed_until END WHERE workspace_id = ?1 AND id = ?6',
      t,
      updated.first_responded_at,
      updated.status,
      updated.solved_at,
      ticket.id,
      ticket.snoozed_until && !updated.snoozed_until ? 1 : 0,
      input.keepStatus ? 1 : 0,
    ),
    auditStmt(ws, ticket.id, input.actor, input.public ? 'message.public' : 'message.note'),
  ];
  if (updated.status !== ticket.status) {
    stmts.push(auditStmt(ws, ticket.id, input.actor, 'status', `${ticket.status} → ${updated.status}`));
    const p = slaPause(ticket, updated.status, t);
    if (p.sla_paused_at !== (ticket.sla_paused_at ?? null)) {
      Object.assign(updated, p);
      stmts.push(
        ws.prepare('UPDATE tickets SET sla_paused_at = ?2, resolution_due_at = ?3, sla_paused_ms = ?5 WHERE workspace_id = ?1 AND id = ?4', p.sla_paused_at, p.resolution_due_at, ticket.id, p.sla_paused_ms),
      );
    }
  }
  stmts.push(...(await storeAttachments(deps.env, ws, ticket.id, message.id, input.attachments ?? [])));
  // Thread headers must be read before our own message id is inserted.
  const thread = mailsOut && !input.silent ? await threadHeaders(ws, ticket.id) : {};
  await ws.batch(stmts);

  if (mailsOut && !input.silent) {
    // Mail no person wrote (a rule's reply) says so, like the acknowledgement:
    // other systems' auto-responders then leave it alone instead of answering.
    const autoHeader: Record<string, string> = input.authorType === 'system' ? { 'Auto-Submitted': 'auto-replied' } : {};
    const contact = await getContact(ws, ticket.contact_id);
    if (contact?.email) {
      const token = await createPortalToken(ws, contact.id);
      await sendMail(deps.env, ws, {
        to: contact.email,
        from: fromAddress(deps.env, w),
        replyTo: ticketReplyAddress(deps.env, w, ticket.number),
        subject: ticketSubject(ticket),
        text: `${body}\n\n--\n${i18n(w.locale, 'mail.reply_footer', { url: portalUrl(deps.origin, token) })}\n`,
        ticketId: ticket.id,
        headers: { 'Message-ID': message.email_message_id!, ...autoHeader, ...thread },
      });
    }
    // CCs get the reply too, but never the requester's portal link (it opens all their tickets).
    const { listCcs } = await import('./ccs');
    for (const cc of await listCcs(ws, ticket.id)) {
      await sendMail(deps.env, ws, {
        to: cc,
        from: fromAddress(deps.env, w),
        replyTo: ticketReplyAddress(deps.env, w, ticket.number),
        subject: ticketSubject(ticket),
        text: `${body}\n\n--\n${i18n(w.locale, 'mail.cc_footer', { number: ticket.number })}\n`,
        ticketId: ticket.id,
        headers: { 'Message-ID': message.email_message_id!, ...autoHeader, ...thread },
      });
    }
  }
  if (input.authorType === 'contact' && ticket.assignee_id) {
    await notifyAgent(deps, ws, w, ticket.assignee_id, updated, 'New reply on', `${input.actor.name ?? 'The requester'} wrote:\n\n${truncate(body, 2000)}`, 'reply');
  }
  // Followers hear about new messages in-app (not by email); the author never
  // notifies themselves, and the assignee was already told about requester replies.
  {
    const followers = await ws.all<{ user_id: string }>('SELECT user_id FROM ticket_followers WHERE workspace_id = ?1 AND ticket_id = ?2', ticket.id);
    const skip = new Set([input.actor.id ?? '', input.authorType === 'contact' ? (ticket.assignee_id ?? '') : '']);
    const who = input.authorType === 'contact' ? 'The requester' : (input.actor.name ?? 'Someone');
    const kind = input.public ? 'replied' : 'added a note';
    const notify = followers.filter((f) => !skip.has(f.user_id));
    if (notify.length) {
      await ws.batch(notify.map((f) => notificationStmt(ws, f.user_id, ticket.id, 'reply', `${who} ${kind} on #${ticket.number}: ${truncate(body.replace(/\s+/g, ' '), 120)}`)));
    }
    // Writing on a ticket follows it, so you hear about the answer.
    if (input.authorType === 'agent' && input.actor.type === 'agent' && input.actor.id) {
      await ws.run('INSERT OR IGNORE INTO ticket_followers (workspace_id, ticket_id, user_id, created_at) VALUES (?1, ?2, ?3, ?4)', ticket.id, input.actor.id, t);
    }
  }
  // @mentions in an agent's internal note notify the mentioned teammates.
  if (input.authorType === 'agent' && !input.public && body.includes('@')) {
    const { listMembers } = await import('./context');
    const members = await listMembers(ws);
    // Only a real teammate's note can mention (not e.g. notes imported from Chatwoot).
    const byMember = input.actor.type === 'agent' && members.some((m) => m.id === input.actor.id);
    for (const m of byMember ? mentionedMembers(body, members) : []) {
      if (m.id === input.actor.id) continue;
      await notifyAgent(deps, ws, w, m.id, updated, `${input.actor.name ?? 'A teammate'} mentioned you on`, truncate(body, 2000), 'mention');
    }
  }
  await announce(deps, ws, 'message.created', updated, { message: messageJson(message) });
  return { message, ticket: updated };
}

// ------------------------------------------------------------ updates

export interface TicketChanges {
  status?: Status;
  priority?: Priority;
  assigneeId?: string | null;
  groupId?: string | null;
  tags?: string[];
  subject?: string;
}

export async function updateTicket(
  deps: Deps,
  ws: Scoped,
  w: WorkspaceRow,
  ticket: TicketRow,
  changes: TicketChanges,
  actor: Actor,
  /**
   * `silent` skips mail to the requester (CSAT survey), e.g. for sample data.
   * `noRules` is set by the rules engine itself so rules never re-trigger.
   */
  opts: { silent?: boolean; noRules?: boolean } = {},
): Promise<TicketRow> {
  const t = now();
  const next: TicketRow = { ...ticket };
  const stmts: D1PreparedStatement[] = [];
  const changed: string[] = [];

  if (changes.status && changes.status !== ticket.status) {
    next.status = changes.status;
    // Any explicit status change ends a snooze (the snooze route sets it again).
    next.snoozed_until = null;
    if (changes.status === 'solved') next.solved_at = t;
    else if (changes.status !== 'closed') next.solved_at = null;
    Object.assign(next, slaPause(ticket, changes.status, t));
    stmts.push(auditStmt(ws, ticket.id, actor, 'status', `${ticket.status} → ${changes.status}`));
    changed.push('status');
  }
  if (changes.priority && changes.priority !== ticket.priority) {
    next.priority = changes.priority;
    // Targets are measured from creation, so raising priority can make a ticket overdue at once.
    const due = await slaTargets(ws, changes.priority, ticket.created_at, parseSchedule(w.business_hours), await slaPercentFor(ws, ticket.contact_id));
    next.first_response_due_at = due.fr;
    // Keep the credit for time already spent waiting on the customer.
    next.resolution_due_at = due.res === null ? null : due.res + (next.sla_paused_ms ?? 0);
    // A breach stays recorded while the new target is already past too, so an
    // escalation that raises priority doesn't re-alert on the next cron run.
    const nowState = slaState(next, t);
    if (nowState.kind !== 'overdue') next.sla_breached_at = null;
    stmts.push(auditStmt(ws, ticket.id, actor, 'priority', `${ticket.priority} → ${changes.priority}`));
    changed.push('priority');
  }
  if (changes.groupId !== undefined && changes.groupId !== ticket.group_id) {
    let name = 'none';
    if (changes.groupId) {
      const g = await ws.first<{ name: string }>('SELECT name FROM groups WHERE workspace_id = ?1 AND id = ?2', changes.groupId);
      if (!g) throw new Error('unknown group');
      name = g.name;
    }
    next.group_id = changes.groupId;
    stmts.push(auditStmt(ws, ticket.id, actor, 'group', name));
    changed.push('group');
    // Moving an unassigned ticket into a round-robin group picks the next agent,
    // unless this same change sets the assignee explicitly.
    const willBeUnassigned = changes.assigneeId === undefined ? !ticket.assignee_id : !changes.assigneeId;
    if (changes.groupId && willBeUnassigned && changes.assigneeId === undefined) {
      const rr = await nextRoundRobin(ws, changes.groupId);
      if (rr) changes = { ...changes, assigneeId: rr };
    }
  }
  let newAssignee: string | null = null;
  if (changes.assigneeId !== undefined && changes.assigneeId !== ticket.assignee_id) {
    if (changes.assigneeId) {
      const m = await ws.first<{ name: string }>(
        "SELECT u.name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?1 AND m.user_id = ?2 AND m.role != 'collaborator'",
        changes.assigneeId,
      );
      if (!m) throw new Error('assignee is not an assignable member of this workspace');
      newAssignee = changes.assigneeId;
      stmts.push(auditStmt(ws, ticket.id, actor, 'assignee', m.name));
    } else {
      stmts.push(auditStmt(ws, ticket.id, actor, 'assignee', 'unassigned'));
    }
    next.assignee_id = changes.assigneeId;
    changed.push('assignee');
  }
  if (changes.subject !== undefined) {
    const s = truncate(changes.subject.replace(/[\r\n]+/g, ' ').trim(), MAX_SUBJECT);
    if (s && s !== ticket.subject) {
      next.subject = s;
      stmts.push(auditStmt(ws, ticket.id, actor, 'subject', s));
      changed.push('subject');
    }
  }
  let tagsBefore: string[] | undefined;
  if (changes.tags) {
    const before = await ticketTags(ws, ticket.id);
    tagsBefore = before;
    const after = normTags(changes.tags);
    const added = after.filter((x) => !before.includes(x));
    const removed = before.filter((x) => !after.includes(x));
    for (const tag of added) stmts.push(...tagStmts(ws, ticket.id, tag));
    for (const tag of removed) {
      stmts.push(ws.prepare('DELETE FROM ticket_tags WHERE workspace_id = ?1 AND ticket_id = ?2 AND tag = ?3', ticket.id, tag));
    }
    if (added.length || removed.length) {
      const detail = [...added.map((x) => '+' + x), ...removed.map((x) => '-' + x)].join(' ');
      stmts.push(auditStmt(ws, ticket.id, actor, 'tags', detail));
      changed.push('tags');
    }
  }
  if (!changed.length) return ticket;
  next.updated_at = t;
  stmts.unshift(
    ws.prepare(
      `UPDATE tickets SET status = ?2, priority = ?3, assignee_id = ?4, subject = ?5, solved_at = ?6,
         first_response_due_at = ?7, resolution_due_at = ?8, sla_breached_at = ?9, updated_at = ?10, group_id = ?12,
         snoozed_until = CASE WHEN ?13 = 1 THEN NULL ELSE snoozed_until END, sla_paused_at = ?14, sla_paused_ms = ?15
       WHERE workspace_id = ?1 AND id = ?11`,
      next.status,
      next.priority,
      next.assignee_id,
      next.subject,
      next.solved_at,
      next.first_response_due_at,
      next.resolution_due_at,
      next.sla_breached_at,
      t,
      ticket.id,
      next.group_id ?? null,
      changed.includes('status') ? 1 : 0,
      next.sla_paused_at ?? null,
      next.sla_paused_ms ?? 0,
    ),
  );
  await ws.batch(stmts);
  if (newAssignee && newAssignee !== actor.id) {
    await notifyAgent(deps, ws, w, newAssignee, next, 'Assigned to you:', `${actor.name ?? 'Someone'} assigned ticket #${next.number} to you.`, 'assigned');
  }
  await announce(deps, ws, 'ticket.updated', next, { changes: changed });
  if (next.status === 'solved' && ticket.status !== 'solved' && !opts.silent) {
    const { sendCsatSurvey } = await import('./csat');
    // A failed survey email must never undo or fail the status change.
    await sendCsatSurvey(deps, ws, w, next).catch((e) => console.warn('csat survey failed', e));
  }
  if (!opts.noRules) {
    try {
      const { runRules } = await import('./rules');
      return await runRules(deps, ws, w, next, 'updated', null, { ticket, ...(tagsBefore ? { tags: tagsBefore } : {}) });
    } catch (e) {
      console.warn('rules failed', e);
    }
  }
  return next;
}

export { SYSTEM };

/** Placeholders for the custom acknowledgement text (same names as macros). */
export function fillAckTemplate(tpl: string, v: { name: string | null; email: string | null; number: number; subject: string; workspace: string; opens?: string }): string {
  const first = v.name?.trim().split(/\s+/)[0] || 'there';
  const map: Record<string, string> = {
    'requester.name': v.name?.trim() || v.email || '',
    'requester.first_name': first,
    'requester.email': v.email ?? '',
    'ticket.number': String(v.number),
    'ticket.subject': v.subject,
    'workspace.name': v.workspace,
    'business.opens': v.opens ?? '',
  };
  return tpl.replace(/\{\{\s*([a-z_.]+)\s*\}\}/g, (m, k: string) => (Object.hasOwn(map, k) ? map[k]! : m)).trim();
}

// ------------------------------------------------------------ delete

/**
 * Permanently deletes tickets and everything hanging off them (messages,
 * attachments incl. R2 objects, tags, audit, outbox copies). Used by sample-data
 * removal and GDPR erasure; there is no soft delete.
 */
export async function deleteTickets(env: Env, ws: Scoped, ticketIds: string[], notify?: { deps: Deps; reason: 'spam' | 'erasure' | 'retention' }): Promise<number> {
  // Integrations mirror tickets, so tell them which ones are gone (ids and numbers only).
  const gone = notify && ticketIds.length
    ? await ws.all<{ id: string; number: number }>('SELECT id, number FROM tickets WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2))', JSON.stringify(ticketIds.slice(0, 1000)))
    : [];
  // A few queries per chunk of ids (json_each), not per ticket, so erasing a
  // contact with hundreds of tickets stays well inside D1's per-request
  // query budget.
  let deleted = 0;
  const IN = 'IN (SELECT value FROM json_each(?2))';
  for (let i = 0; i < ticketIds.length; i += 200) {
    const ids = JSON.stringify(ticketIds.slice(i, i + 200));
    const files = await ws.all<{ r2_key: string }>(`SELECT r2_key FROM attachments WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids);
    // R2 bulk delete takes up to 1000 keys.
    for (let j = 0; j < files.length && env.FILES; j += 1000) await env.FILES.delete(files.slice(j, j + 1000).map((f) => f.r2_key));
    const res = await ws.batch([
      ws.prepare(`DELETE FROM attachments WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM messages WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM ticket_tags WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM audit_log WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM outbox WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM portal_tokens WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM csat_ratings WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM notifications WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM ticket_field_values WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM ticket_ccs WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM ticket_followers WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM time_entries WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM ticket_reads WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM rule_checks WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM scheduled_messages WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      ws.prepare(`DELETE FROM side_threads WHERE workspace_id = ?1 AND ticket_id ${IN}`, ids),
      // Stored webhook payloads are full copies of the ticket and its
      // messages (subject, body, requester name): deleting the ticket must
      // delete them too, or erasure and retention leave the content behind
      // (and a pending retry would still send it). json_valid keeps one odd
      // row from failing the whole delete.
      ws.prepare(`DELETE FROM webhook_deliveries WHERE workspace_id = ?1 AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.data.ticket.id') END ${IN}`, ids),
      ws.prepare(`DELETE FROM ticket_links WHERE workspace_id = ?1 AND (ticket_id ${IN} OR other_id ${IN})`, ids),
      ws.prepare(`DELETE FROM tickets WHERE workspace_id = ?1 AND id ${IN}`, ids),
    ]);
    deleted += res[res.length - 1]?.meta.changes ?? 0;
  }
  if (notify && gone.length) await emitWebhook(notify.deps, ws, 'ticket.deleted', { tickets: gone, reason: notify.reason });
  return deleted;
}
