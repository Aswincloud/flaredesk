import { Hono } from 'hono';
import type { Env } from '../env';
import { depsFrom, type Deps, type WorkspaceRow } from '../lib/context';
import { randomToken, sha256Hex } from '../lib/crypto';
import { scoped, type Scoped } from '../lib/db';
import { rateLimit } from '../lib/ratelimit';
import { validWebhookUrl } from '../lib/webhooks';
import { EMAIL_RE, htmlToText, normEmail } from '../lib/text';
import { createPortalToken, portalUrl } from '../lib/portal';
import { addMessage, createTicket, getContact, isPriority, type Priority, type TicketRow } from '../lib/tickets';

// Chatwoot → flaredesk hand-off. Point a Chatwoot webhook (Settings →
// Integrations → Webhooks) or an automation at /integrations/chatwoot/<token>.
// We understand Chatwoot's `conversation_created` and `message_created` events,
// plus a simple JSON shape for scripts:
//   { "email": "...", "name": "...", "subject": "...", "body": "...",
//     "conversation_id": 42, "conversation_url": "https://...",
//     "portal_link": true, "priority": "high", "note": "..." }
// A conversation maps to one ticket via external_ref `chatwoot:<account>:<id>`.

export async function createChatwootToken(ws: Scoped): Promise<string> {
  const token = `cw_${randomToken(24)}`;
  await ws.run('UPDATE workspaces SET chatwoot_token_hash = ?2 WHERE workspace_id = ?1', await sha256Hex(token));
  return token;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

export interface Normalized {
  kind: 'conversation' | 'message';
  account: string;
  conversationId: string;
  email: string;
  name: string;
  phone: string;
  subject: string;
  body: string;
  /** incoming = from the customer; outgoing = a Chatwoot agent; note = private note. */
  direction: 'incoming' | 'outgoing' | 'note';
  senderName: string;
  url: string;
  /** Simple JSON only: answer with a ticket-scoped portal link (for customers without email). */
  portalLink?: boolean;
  /** Simple JSON only: priority for a ticket created by this call. */
  priority?: Priority;
  /** Simple JSON only: an internal note added to a ticket created by this call (a bot's summary, links for agents). */
  note?: string;
}

/** Maps the supported payload shapes onto one structure, or null if we should ignore it. */
export function normalize(p: Json, baseUrl: string | null): Normalized | null {
  const event = s(p['event']);
  const account = s(obj(p['account'])['id']) || s(p['account_id']) || '0';
  const mkUrl = (conv: string, given: string) =>
    /^https:\/\//.test(given) ? given : baseUrl && conv ? `${baseUrl.replace(/\/+$/, '')}/app/accounts/${account}/conversations/${conv}` : '';

  if (!event) {
    const conv = s(p['conversation_id']);
    const priority = p['priority'];
    const note = s(p['note']);
    return {
      ...(note ? { note } : {}),
      ...(p['portal_link'] === true ? { portalLink: true } : {}),
      // An unknown value is ignored rather than refused: a typo in a bot must not lose the ticket.
      ...(isPriority(priority) ? { priority } : {}),
      kind: 'conversation',
      account,
      conversationId: conv,
      email: normEmail(s(p['email'])),
      name: s(p['name']),
      phone: s(p['phone']),
      subject: s(p['subject']),
      body: s(p['body']),
      direction: 'incoming',
      senderName: s(p['name']),
      url: mkUrl(conv, s(p['conversation_url'])),
    };
  }
  if (event === 'conversation_created') {
    const conv = s(p['display_id']) || s(p['id']);
    const sender = obj(obj(p['meta'])['sender']);
    const msgs = Array.isArray(p['messages']) ? (p['messages'] as unknown[]).map(obj) : [];
    const first = msgs.find((m) => !m['private']);
    return {
      kind: 'conversation',
      account,
      conversationId: conv,
      email: normEmail(s(sender['email'])),
      name: s(sender['name']),
      phone: s(sender['phone_number']),
      subject: s(obj(p['additional_attributes'])['mail_subject']),
      body: s(first?.['content']),
      direction: 'incoming',
      senderName: s(sender['name']),
      url: mkUrl(conv, ''),
    };
  }
  if (event === 'message_created') {
    const conv = obj(p['conversation']);
    const convId = s(conv['display_id']) || s(conv['id']);
    const sender = obj(p['sender']);
    const contact = obj(obj(conv['meta'])['sender']);
    const type = s(p['message_type']);
    if (type !== 'incoming' && type !== 'outgoing') return null; // activity/template messages
    return {
      kind: 'message',
      account,
      conversationId: convId,
      email: normEmail(s(contact['email']) || (type === 'incoming' ? s(sender['email']) : '')),
      name: s(contact['name']) || (type === 'incoming' ? s(sender['name']) : ''),
      phone: s(contact['phone_number']),
      subject: '',
      body: s(p['content']) || htmlToText(s(p['content_attributes'])),
      direction: p['private'] ? 'note' : type,
      senderName: s(sender['name']),
      url: mkUrl(convId, ''),
    };
  }
  return null;
}

export interface ChatwootResult {
  action: 'created' | 'appended' | 'exists' | 'ignored';
  ticket?: number;
  /** The ticket's status after this call. */
  status?: TicketRow['status'];
  portal_url?: string;
}

export async function handleChatwoot(deps: Deps, w: WorkspaceRow, payload: Json): Promise<ChatwootResult> {
  const n = normalize(payload, w.chatwoot_base_url);
  if (!n) return { action: 'ignored' };
  const ws = scoped(deps.env.DB, w.id);
  const ref = n.conversationId ? `chatwoot:${n.account}:${n.conversationId}` : null;
  const existing = ref
    ? await ws.first<TicketRow>("SELECT * FROM tickets WHERE workspace_id = ?1 AND external_ref = ?2 AND status != 'closed' ORDER BY created_at DESC LIMIT 1", ref)
    : null;
  const actorName = n.senderName || 'Chatwoot';
  // A fresh ticket-scoped token on every call: the link opens this one ticket
  // and nothing else of the contact, because whoever holds the conversation
  // (a phone number, an Instagram handle) has never proven an email address.
  // Earlier links keep working until they expire.
  const withLink = async (r: { action: ChatwootResult['action']; ticket: TicketRow }): Promise<ChatwootResult> => {
    const out: ChatwootResult = { action: r.action, ticket: r.ticket.number, status: r.ticket.status };
    // Every ticket has a requester; a contact-less row would just get no link.
    if (n.portalLink && r.ticket.contact_id) out.portal_url = portalUrl(deps.origin, await createPortalToken(ws, r.ticket.contact_id, r.ticket.id));
    return out;
  };
  // "lookup": true - read-only: how is this conversation's latest ticket
  // doing? Unlike every other call it also finds a closed one, so a bot can
  // answer "is my ticket closed?". Never writes a message or opens a ticket.
  if (payload['lookup'] === true) {
    const latest = existing ?? (ref ? await ws.first<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND external_ref = ?2 ORDER BY created_at DESC LIMIT 1', ref) : null);
    return latest ? withLink({ action: 'exists', ticket: latest }) : { action: 'ignored' };
  }
  // "Link only": the bot wants the customer's link but has nothing to add.
  // It must neither append an empty message nor open a ticket of its own.
  const linkOnly = n.portalLink === true && !n.body;

  if (existing) {
    if (n.kind === 'conversation' && !n.body) return withLink({ action: 'exists', ticket: existing });
    const contact = await getContact(ws, existing.contact_id);
    const r = await addMessage(deps, ws, w, existing, {
      body: n.body || '(empty message)',
      public: n.direction !== 'note',
      ...(n.direction === 'incoming'
        ? { authorType: 'contact' as const, actor: { type: 'contact' as const, id: contact?.id ?? null, name: contact?.name ?? actorName } }
        : { authorType: 'agent' as const, actor: { type: 'api' as const, name: `${actorName} (Chatwoot)` } }),
      // Chatwoot already delivered this message to the customer.
      silent: true,
      // "reopen": false - the caller knows this message ("ok", "is it
      // closed?") asks for nothing, so a solved ticket stays solved.
      ...(payload['reopen'] === false ? { keepStatus: true } : {}),
    });
    return withLink({ action: 'appended', ticket: r.ticket });
  }
  if (linkOnly) return { action: 'ignored' };
  // "append_only": true (either payload shape) - a caller mirroring a
  // conversation that it believes is ticketed. Its idea of that can be stale
  // (a label left on a conversation from long ago), and a stray "Hi" must
  // not open a new ticket.
  if (payload['append_only'] === true) return { action: 'ignored' };
  // Agents' replies and notes on a conversation we never saw: nothing to attach to.
  if (n.direction !== 'incoming') return { action: 'ignored' };
  if (!n.email && !n.phone && !n.name) return { action: 'ignored' };
  const { ticket } = await createTicket(deps, ws, w, {
    subject: n.subject || `Chatwoot conversation${n.conversationId ? ' #' + n.conversationId : ''}${n.name ? ' with ' + n.name : ''}`,
    body: n.body || '(conversation handed over from Chatwoot)',
    channel: 'chatwoot',
    contact: { email: EMAIL_RE.test(n.email) ? n.email : null, name: n.name || null, phone: n.phone || null },
    // createTicket computes the SLA due times from this priority.
    ...(n.priority ? { priority: n.priority } : {}),
    externalRef: ref,
    externalUrl: n.url || null,
    actor: { type: 'api', name: 'Chatwoot' },
    acknowledge: false,
  });
  // The body is the requester's own message (they see it in the portal);
  // anything meant only for agents - a bot's summary, the Chatwoot link -
  // goes in an internal note instead.
  if (n.note) {
    await addMessage(deps, ws, w, ticket, { body: n.note, public: false, authorType: 'system', actor: { type: 'api', name: 'Chatwoot' }, silent: true });
  }
  return withLink({ action: 'created', ticket });
}

// ------------------------------------------------------------ flaredesk → Chatwoot

/**
 * The Chatwoot conversation a ticket came from. Account and conversation ids
 * are digits only: the ref is built from caller-supplied JSON and ends up in
 * a URL path.
 */
export function chatwootConversation(externalRef: string | null): { account: string; conversation: string } | null {
  const m = /^chatwoot:(\d{1,12}):(\d{1,12})$/.exec(externalRef ?? '');
  // Account 0 is our placeholder for "no account given"; Chatwoot has none.
  return m && m[1] !== '0' ? { account: m[1]!, conversation: m[2]! } : null;
}

/** Chatwoot API access tokens are short base64-ish strings; anything else would only end up in a header. */
export const validChatwootApiToken = (t: string): boolean => /^[A-Za-z0-9_-]{8,200}$/.test(t);

/**
 * Copies a requester's portal reply into the Chatwoot conversation as a
 * PRIVATE note, so the bot / agents there see it without Chatwoot sending it
 * to the customer a second time. Best effort: never throws, and the token
 * never reaches a log line. Only portal replies come here; messages that
 * arrived from Chatwoot are never sent back, so the two can't loop.
 */
export async function copyReplyToChatwoot(w: Pick<WorkspaceRow, 'chatwoot_base_url' | 'chatwoot_api_token'>, ticket: Pick<TicketRow, 'number' | 'external_ref'>, text: string): Promise<boolean> {
  const conv = chatwootConversation(ticket.external_ref);
  const base = (w.chatwoot_base_url ?? '').replace(/\/+$/, '');
  const token = w.chatwoot_api_token ?? '';
  // Same egress rules as webhooks (https, no internal hosts), checked again
  // here in case the setting predates them.
  if (!conv || !base || !token || !validWebhookUrl(base)) return false;
  const url = `${base}/api/v1/accounts/${conv.account}/conversations/${conv.conversation}/messages`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      // A 30x must not bounce the token to another host.
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'flaredesk-chatwoot/1', api_access_token: token },
      body: JSON.stringify({ content: `Customer replied on ticket #${ticket.number} via the ticket link:\n\n${text}`, message_type: 'outgoing', private: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.warn('chatwoot copy failed', new URL(base).hostname, `#${ticket.number}`, res.status);
    return res.ok;
  } catch (e) {
    console.warn('chatwoot copy failed', new URL(base).hostname, `#${ticket.number}`, e instanceof Error ? e.name : 'error');
    return false;
  }
}

export const chatwoot = new Hono<{ Bindings: Env }>();

chatwoot.post('/integrations/chatwoot/:token', async (c) => {
  const token = c.req.param('token');
  if (!/^cw_[A-Za-z0-9_-]{20,64}$/.test(token)) return c.json({ error: 'not found' }, 404);
  // Unscoped by necessity: the token identifies the workspace.
  const w = await c.env.DB.prepare('SELECT * FROM workspaces WHERE chatwoot_token_hash = ?1').bind(await sha256Hex(token)).first<WorkspaceRow>();
  if (!w) return c.json({ error: 'not found' }, 404);
  if (!(await rateLimit(c.env.DB, w.id, 'chatwoot', 300, 60_000))) return c.json({ error: 'rate limited' }, 429);
  let payload: Json;
  try {
    payload = obj(await c.req.json());
  } catch {
    return c.json({ error: 'body must be JSON' }, 400);
  }
  const deps = depsFrom(c);
  const r = await handleChatwoot(deps, w, payload);
  return c.json(r, r.action === 'created' ? 201 : 200);
});
