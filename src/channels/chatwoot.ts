import { Hono } from 'hono';
import type { Env } from '../env';
import { depsFrom, type Deps, type WorkspaceRow } from '../lib/context';
import { randomToken, sha256Hex } from '../lib/crypto';
import { scoped, type Scoped } from '../lib/db';
import { rateLimit } from '../lib/ratelimit';
import { EMAIL_RE, htmlToText, normEmail } from '../lib/text';
import { addMessage, createTicket, getContact, type TicketRow } from '../lib/tickets';

// Chatwoot → flaredesk hand-off. Point a Chatwoot webhook (Settings →
// Integrations → Webhooks) or an automation at /integrations/chatwoot/<token>.
// We understand Chatwoot's `conversation_created` and `message_created` events,
// plus a simple JSON shape for scripts:
//   { "email": "...", "name": "...", "subject": "...", "body": "...",
//     "conversation_id": 42, "conversation_url": "https://..." }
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
}

/** Maps the supported payload shapes onto one structure, or null if we should ignore it. */
export function normalize(p: Json, baseUrl: string | null): Normalized | null {
  const event = s(p['event']);
  const account = s(obj(p['account'])['id']) || s(p['account_id']) || '0';
  const mkUrl = (conv: string, given: string) =>
    /^https:\/\//.test(given) ? given : baseUrl && conv ? `${baseUrl.replace(/\/+$/, '')}/app/accounts/${account}/conversations/${conv}` : '';

  if (!event) {
    const conv = s(p['conversation_id']);
    return {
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

export async function handleChatwoot(deps: Deps, w: WorkspaceRow, payload: Json): Promise<{ action: string; ticket?: number }> {
  const n = normalize(payload, w.chatwoot_base_url);
  if (!n) return { action: 'ignored' };
  const ws = scoped(deps.env.DB, w.id);
  const ref = n.conversationId ? `chatwoot:${n.account}:${n.conversationId}` : null;
  const existing = ref
    ? await ws.first<TicketRow>("SELECT * FROM tickets WHERE workspace_id = ?1 AND external_ref = ?2 AND status != 'closed' ORDER BY created_at DESC LIMIT 1", ref)
    : null;
  const actorName = n.senderName || 'Chatwoot';

  if (existing) {
    if (n.kind === 'conversation' && !n.body) return { action: 'exists', ticket: existing.number };
    const contact = await getContact(ws, existing.contact_id);
    const r = await addMessage(deps, ws, w, existing, {
      body: n.body || '(empty message)',
      public: n.direction !== 'note',
      ...(n.direction === 'incoming'
        ? { authorType: 'contact' as const, actor: { type: 'contact' as const, id: contact?.id ?? null, name: contact?.name ?? actorName } }
        : { authorType: 'agent' as const, actor: { type: 'api' as const, name: `${actorName} (Chatwoot)` } }),
      // Chatwoot already delivered this message to the customer.
      silent: true,
    });
    return { action: 'appended', ticket: r.ticket.number };
  }
  // Agents' replies and notes on a conversation we never saw: nothing to attach to.
  if (n.direction !== 'incoming') return { action: 'ignored' };
  if (!n.email && !n.phone && !n.name) return { action: 'ignored' };
  const { ticket } = await createTicket(deps, ws, w, {
    subject: n.subject || `Chatwoot conversation${n.conversationId ? ' #' + n.conversationId : ''}${n.name ? ' with ' + n.name : ''}`,
    body: n.body || '(conversation handed over from Chatwoot)',
    channel: 'chatwoot',
    contact: { email: EMAIL_RE.test(n.email) ? n.email : null, name: n.name || null, phone: n.phone || null },
    externalRef: ref,
    externalUrl: n.url || null,
    actor: { type: 'api', name: 'Chatwoot' },
    acknowledge: false,
  });
  return { action: 'created', ticket: ticket.number };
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
