import PostalMime, { type Email } from 'postal-mime';
import type { Env } from '../env';
import type { Deps, WorkspaceRow } from '../lib/context';
import { scoped, type Scoped } from '../lib/db';
import { followMerges } from '../lib/relations';
import { isBlocked } from '../lib/blocklist';
import { addCcs, listCcs } from '../lib/ccs';
import { MAX_FILES } from '../lib/http';
import { sideThreadByToken } from '../lib/side';
import { EMAIL_RE, htmlToText, normEmail, stripQuotedReply } from '../lib/text';
import { addMessage, createTicket, getContact, getTicket, getTicketById, inboundAddress, mailDomain, notifyAgent, type FileInput, type TicketRow } from '../lib/tickets';

// Inbound mail: Cloudflare Email Routing delivers to the Worker's `email()`
// handler. A message either starts a ticket or is appended to one.
//
// Which ticket a reply belongs to, strongest signal first:
//   1. In-Reply-To / References matching a Message-ID we stored or sent
//      (unguessable, so any sender — e.g. someone CC'd — may continue the thread)
//   2. plus-address `slug+123@domain`, or 3. `[#123]` in the subject. These are
//      guessable, so they only thread when the sender is the ticket's requester;
//      otherwise the mail opens a new ticket instead of injecting into someone else's.

export interface InboundResult {
  action: 'created' | 'appended' | 'rejected' | 'ignored';
  ticket?: number;
  reason?: string;
}

export interface InboundInput {
  from: string;
  to: string;
  raw: string | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>;
}

/** Resolves the workspace from the envelope recipient. Returns the ticket number from a plus-address too. */
export async function workspaceForRecipient(
  env: Env,
  to: string,
): Promise<{ w: WorkspaceRow; plusNumber: number | null; groupId?: string | null; sideToken?: string | null } | null> {
  const addr = normEmail(to);
  const [local = '', domain = ''] = addr.split('@');
  const [base = '', plus] = local.split('+');
  const plusNumber = plus && /^\d{1,9}$/.test(plus) ? Number(plus) : null;
  const sideToken = plus?.startsWith('side-') ? plus.slice(5) : null;
  // Unscoped by necessity: the recipient address is what identifies the workspace.
  const explicit = await env.DB.prepare('SELECT * FROM workspaces WHERE inbound_address = ?1 OR inbound_address = ?2')
    .bind(addr, `${base}@${domain}`)
    .first<WorkspaceRow>();
  if (explicit) return { w: explicit, plusNumber, sideToken };
  const inboundDomain = domain === mailDomain(env).toLowerCase();
  if (inboundDomain) {
    const bySlug = await env.DB.prepare('SELECT * FROM workspaces WHERE slug = ?1 AND inbound_address IS NULL').bind(base).first<WorkspaceRow>();
    if (bySlug) return { w: bySlug, plusNumber, sideToken };
  }
  // Unscoped by necessity, as above: extra addresses route to a workspace (and maybe a group).
  const route = await env.DB.prepare('SELECT workspace_id, group_id FROM inbound_routes WHERE address = ?1 OR address = ?2')
    .bind(addr, `${base}@${domain}`)
    .first<{ workspace_id: string; group_id: string | null }>();
  if (route) {
    const w = await scoped(env.DB, route.workspace_id).first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1');
    if (w) return { w, plusNumber, groupId: route.group_id, sideToken };
  }
  return null;
}

/**
 * Other people on the mail (Cc and extra To recipients), minus any address of
 * ours: the envelope recipient, the workspace inbound address and its
 * plus-variants.
 */
export function ccCandidates(email: Email, envelopeTo: string, w: WorkspaceRow, env: Env, routed: string[] = []): string[] {
  const from = normEmail((w.email_from || env.EMAIL_FROM || '').replace(/^.*<|>.*$/g, ''));
  const ours = [normEmail(envelopeTo), normEmail(inboundAddress(env, w)), ...(from ? [from] : []), ...routed.map(normEmail)].map((a) => {
    const [local = '', domain = ''] = a.split('@');
    return { base: local.split('+')[0], domain };
  });
  const isOurs = (a: string) => {
    const [local = '', domain = ''] = a.split('@');
    const base = local.split('+')[0];
    return ours.some((o) => o.domain === domain && o.base === base);
  };
  const all = [...(email.cc ?? []), ...(email.to ?? [])].flatMap((x) => ('group' in x && Array.isArray(x.group) ? x.group : [x]));
  return all.map((x) => normEmail((x as { address?: string }).address ?? '')).filter((a) => a && !isOurs(a));
}

/**
 * Recognises a forwarded email (Gmail, Outlook, Apple Mail style) and returns
 * the original sender, subject and text. Null when it isn't one.
 */
export function parseForward(subject: string, body: string): { from: string; name: string | null; subject: string; body: string } | null {
  if (!/^\s*(fwd?|fw|wg|tr|rv)\s*:/i.test(subject)) return null;
  const marker = /^[-\s]*(?:forwarded message|original message|begin forwarded message|weitergeleitete nachricht|message transféré|mensaje reenviado)[-\s:]*$/im;
  const m = marker.exec(body);
  const after = m ? body.slice(m.index + m[0].length) : body;
  const fromLine = /^\s*(?:from|von|de)\s*:\s*(.+)$/im.exec(after);
  if (!fromLine) return null;
  const raw = fromLine[1]!.trim();
  const addr = /<([^<>\s]+@[^<>\s]+)>/.exec(raw)?.[1] ?? /([^\s<>"\[\]]+@[^\s<>"\[\]]+)/.exec(raw)?.[1];
  if (!addr) return null;
  // Old Outlook writes "Name [mailto:x@y]"; strip that and trailing punctuation, then validate.
  const from = normEmail(addr.replace(/^mailto:/i, '').replace(/[.,;:)\]]+$/, ''));
  if (!EMAIL_RE.test(from)) return null;
  const name = raw.replace(/<[^>]*>/, '').replace(/"/g, '').trim() || null;
  // The original text starts after the header block (first blank line after From:).
  const headerStart = after.indexOf(fromLine[0]);
  const rest = after.slice(headerStart + fromLine[0].length);
  const blank = /\n\s*\n/.exec(rest);
  const original = (blank ? rest.slice(blank.index) : rest).trim();
  const origSubject = /^\s*(?:subject|betreff|objet|asunto)\s*:\s*(.+)$/im.exec(after)?.[1]?.trim();
  return {
    from,
    name: name && name !== from ? name.slice(0, 200) : null,
    subject: (origSubject || subject.replace(/^\s*(fwd?|fw|wg|tr|rv)\s*:\s*/i, '')).slice(0, 250) || '(no subject)',
    body: original || '(empty message)',
  };
}

/**
 * The header From is only as good as the sender's domain policy, and senders
 * can write their own Authentication-Results headers. So: the envelope sender
 * must match, and only the TOPMOST Authentication-Results counts, and only if
 * it was added by our receiving server (its authserv-id, TRUSTED_AUTHSERV_ID,
 * default mx.cloudflare.net). It must show DMARC pass for the From domain, or
 * DKIM pass signed by exactly that domain.
 */
export function authenticatedSender(email: Email, envelopeFrom: string, fromAddr: string, trustedId = 'mx.cloudflare.net'): boolean {
  if (normEmail(envelopeFrom) !== fromAddr) return false;
  const domain = fromAddr.split('@')[1] ?? '';
  const top = email.headers.find((h) => h.key.toLowerCase() === 'authentication-results')?.value.toLowerCase() ?? '';
  const authservId = top.split(';')[0]?.trim().split(/\s+/)[0] ?? '';
  if (!top || authservId !== trustedId.toLowerCase()) return false;
  const methods = top.split(';').slice(1).map((m) => m.trim());
  const prop = (m: string, key: string) => new RegExp(`(?:^|\\s)${key.replace(/\./g, '\\.')}=@?([^\\s;]+)`).exec(m)?.[1] ?? '';
  return methods.some(
    (m) => (/^dmarc=pass\b/.test(m) && prop(m, 'header.from') === domain) || (/^dkim=pass\b/.test(m) && prop(m, 'header.d') === domain),
  );
}

function header(email: Email, key: string): string {
  return email.headers.find((h) => h.key.toLowerCase() === key)?.value ?? '';
}

/** Auto-replies, bounces and list mail must never trigger our own auto-reply (mail loops). */
/**
 * The sender marked the mail important (Outlook "Importance: High",
 * X-Priority 1/2, or Priority: urgent). Mapped to high, never urgent:
 * customers mark mail important freely, so it nudges rather than alarms.
 */
export function markedImportant(email: Email): boolean {
  return (
    /^high\b/i.test(header(email, 'importance').trim()) ||
    /^[12]\b/.test(header(email, 'x-priority').trim()) ||
    /^urgent\b/i.test(header(email, 'priority').trim())
  );
}

export function isAutomated(email: Email): boolean {
  const auto = header(email, 'auto-submitted').toLowerCase();
  const prec = header(email, 'precedence').toLowerCase();
  return (
    (!!auto && auto !== 'no') ||
    ['bulk', 'junk', 'list', 'auto_reply'].includes(prec) ||
    !!header(email, 'x-autoreply') ||
    !!header(email, 'x-autorespond') ||
    !!header(email, 'list-id')
  );
}

/**
 * A machine answering one of our mails for a person who is away: a vacation
 * or out-of-office responder (RFC 3834 `Auto-Submitted: auto-replied`, or the
 * older headers responders set). Narrower than isAutomated on purpose: list
 * mail and `auto-generated` notices can carry a real person's answer (a
 * shared mailbox behind a mailing list, another help desk's reply), and that
 * must reopen a ticket as usual.
 */
export function isAutoReply(email: Email): boolean {
  return (
    header(email, 'auto-submitted').trim().toLowerCase().startsWith('auto-replied') ||
    header(email, 'precedence').trim().toLowerCase() === 'auto_reply' ||
    !!header(email, 'x-autoreply') ||
    !!header(email, 'x-autorespond')
  );
}

function messageIds(s: string | undefined): string[] {
  return (s ?? '').match(/<[^<>\s]+>/g) ?? [];
}

async function ticketByThread(ws: Scoped, email: Email): Promise<TicketRow | null> {
  const ids = [...messageIds(email.inReplyTo), ...messageIds(email.references).reverse()].slice(0, 20);
  for (const id of ids) {
    const row = await ws.first<{ ticket_id: string }>(
      'SELECT ticket_id FROM messages WHERE workspace_id = ?1 AND email_message_id = ?2 LIMIT 1',
      id,
    );
    if (row) return ws.first<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND id = ?2', row.ticket_id);
  }
  return null;
}

function bodyOf(email: Email): string {
  const text = email.text?.trim() ? email.text : email.html ? htmlToText(email.html) : '';
  return text.trim();
}

function filesOf(email: Email): FileInput[] {
  return email.attachments
    .filter((a) => a.disposition !== 'inline' || a.filename)
    // Same cap as the web form and API: thousands of tiny parts would mean
    // thousands of R2 writes and fail the whole message on subrequest limits.
    .slice(0, MAX_FILES)
    .map((a) => ({
      filename: a.filename || 'attachment',
      contentType: a.mimeType || 'application/octet-stream',
      data: typeof a.content === 'string' ? new TextEncoder().encode(a.content) : a.content,
    }));
}

export async function handleInbound(deps: Deps, input: InboundInput): Promise<InboundResult> {
  const target = await workspaceForRecipient(deps.env, input.to);
  if (!target) return { action: 'rejected', reason: 'Unknown recipient' };
  const { w, plusNumber, groupId: routeGroup, sideToken } = target;
  const ws = scoped(deps.env.DB, w.id);
  const email = await PostalMime.parse(input.raw as ArrayBuffer);

  const fromAddr = normEmail(email.from && 'address' in email.from && email.from.address ? email.from.address : input.from);
  const fromName = email.from?.name?.trim().slice(0, 200) || null;
  if (!fromAddr) return { action: 'ignored', reason: 'no sender' };
  // Our own outbound mail bounced back to us: drop it instead of looping.
  const ownFrom = normEmail((w.email_from || deps.env.EMAIL_FROM || '').replace(/^.*<|>.*$/g, ''));
  if (ownFrom && fromAddr === ownFrom) return { action: 'ignored', reason: 'from ourselves' };
  if (await isBlocked(ws, fromAddr)) return { action: 'ignored', reason: 'blocked sender' };

  const routed = (await scoped(deps.env.DB, w.id).all<{ address: string }>('SELECT address FROM inbound_routes WHERE workspace_id = ?1')).map((r) => r.address);
  const automated = isAutomated(email);
  const body = bodyOf(email);
  const files = filesOf(email);
  const messageId = messageIds(email.messageId)[0] ?? null;

  if (messageId) {
    const dup = await ws.first('SELECT id FROM messages WHERE workspace_id = ?1 AND email_message_id = ?2', messageId);
    if (dup) return { action: 'ignored', reason: 'duplicate' };
  }

  // A third party answering a side conversation (to the Reply-To token address,
  // or by replying to our side email's Message-ID): internal note on that ticket.
  const sideRef = sideToken ?? (messageIds(email.inReplyTo).concat(messageIds(email.references)).map((id) => /^<side-([a-z0-9]{16,64})@/.exec(id)?.[1]).find(Boolean) ?? null);
  if (sideRef) {
    const side = await sideThreadByToken(ws, sideRef);
    const sideTicket = side ? await getTicketById(ws, side.ticket_id) : null;
    if (!side || !sideTicket) return { action: 'rejected', reason: 'Unknown conversation' };
    const r = await addMessage(deps, ws, w, sideTicket, {
      body: `Reply from ${fromName ? `${fromName} <${fromAddr}>` : fromAddr} (side conversation):\n\n${stripQuotedReply(body) || '(empty message)'}`,
      public: false,
      authorType: 'system',
      actor: { type: 'system', name: fromName ?? fromAddr },
      emailMessageId: messageId,
      attachments: files,
      silent: true,
    });
    const notify = new Set([side.created_by, sideTicket.assignee_id].filter((x): x is string => !!x));
    for (const userId of notify) {
      await notifyAgent(deps, ws, w, userId, r.ticket, 'Third-party reply on', `${fromName ?? fromAddr} replied to your side conversation.`, 'reply');
    }
    return { action: 'appended', ticket: r.ticket.number };
  }

  let ticket = await ticketByThread(ws, email);
  if (!ticket) {
    const n = plusNumber ?? (() => {
      const m = /\[#(\d{1,9})\]/.exec(email.subject ?? '');
      return m ? Number(m[1]) : null;
    })();
    if (n !== null) {
      const candidate = await getTicket(ws, n);
      const contact = candidate ? await getContact(ws, candidate.contact_id) : null;
      // A merged ticket forwards to the ticket it was merged into.
      if (candidate && contact?.email === fromAddr) ticket = await followMerges(ws, candidate);
    }
  }

  if (ticket) {
    const contact = await getContact(ws, ticket.contact_id);
    const isRequester = contact?.email === fromAddr;
    // From: is trivially forged and ticket numbers are guessable, so anything
    // that grants more than "post a message" (adding CCs who get every future
    // reply, speaking as a teammate) needs an authenticated sender.
    const authentic = authenticatedSender(email, input.from, fromAddr, deps.env.TRUSTED_AUTHSERV_ID || undefined);
    const teammate = isRequester ? null : await ws.first<{ id: string; name: string }>('SELECT id, name FROM users WHERE workspace_id = ?1 AND email = ?2', fromAddr);
    const agent = authentic ? teammate : null;
    // The requester of a ticket merged in from another customer still has the
    // old thread's Message-IDs and number; their later mail must stay internal
    // like the merged messages did, or it shows on this requester's portal.
    const outsider =
      !isRequester &&
      !teammate &&
      !(await listCcs(ws, ticket.id)).includes(fromAddr) &&
      !!(await ws.first(
        `WITH RECURSIVE merged(id) AS (
           SELECT ticket_id FROM ticket_links WHERE workspace_id = ?1 AND other_id = ?2 AND kind = 'merged_into'
           UNION SELECT l.ticket_id FROM ticket_links l JOIN merged m ON l.other_id = m.id WHERE l.workspace_id = ?1 AND l.kind = 'merged_into'
         )
         SELECT 1 FROM merged JOIN tickets t ON t.id = merged.id AND t.workspace_id = ?1
         JOIN contacts c ON c.id = t.contact_id AND c.workspace_id = ?1
         WHERE c.email = ?3 LIMIT 1`,
        ticket.id,
        fromAddr,
      ));
    // Closed tickets stay closed: a late reply starts a fresh ticket.
    if (ticket.status !== 'closed') {
      const r = await addMessage(deps, ws, w, ticket, {
        body: stripQuotedReply(body) || '(empty message)',
        public: true,
        // Mail from a teammate is kept as an internal note so we never re-send it to the customer unreviewed.
        ...(agent
          ? { authorType: 'agent' as const, public: false, actor: { type: 'agent' as const, id: agent.id, name: agent.name } }
          : teammate
            ? // Claims to be a teammate but isn't authenticated: keep it internal and say so.
              { authorType: 'system' as const, public: false, actor: { type: 'system' as const, name: fromAddr }, body: `Unverified email claiming to be from ${teammate.name} <${fromAddr}>:\n\n${stripQuotedReply(body) || '(empty message)'}` }
            : outsider
              ? {
                  authorType: 'contact' as const,
                  public: false,
                  actor: { type: 'contact' as const, id: null, name: fromName ?? fromAddr },
                  body: `Email from ${fromAddr}, the requester of a ticket merged into this one (kept internal so this ticket's requester doesn't see it):\n\n${stripQuotedReply(body) || '(empty message)'}`,
                }
              : { authorType: 'contact' as const, actor: { type: 'contact' as const, id: isRequester ? (contact?.id ?? null) : null, name: fromName ?? fromAddr } }),
        emailMessageId: messageId,
        attachments: files,
        silent: true,
        // "I'm out of the office until Monday" answers nothing: it is filed on
        // the ticket (and the assignee still hears of it), but a solved ticket
        // stays solved and a snoozed or pending one keeps waiting, instead of
        // every reply to an absent customer coming straight back as open.
        ...(isAutoReply(email) ? { keepStatus: true } : {}),
      });
      if (isRequester && authentic && !ticket.requester_verified) {
        await ws.run('UPDATE tickets SET requester_verified = 1 WHERE workspace_id = ?1 AND id = ?2', ticket.id);
      }
      // The requester can copy more people in later; others can't add CCs.
      if (isRequester && authentic) await addCcs(ws, ticket.id, ccCandidates(email, input.to, w, deps.env, routed), [fromAddr]);
      return { action: 'appended', ticket: r.ticket.number };
    }
  }

  // A teammate forwarding a customer's email: open the ticket for the customer.
  // Trusted only when the teammate's address is authenticated (envelope matches
  // and DMARC/DKIM passed): a forged "From: agent" must not open tickets for others.
  const forwarder = authenticatedSender(email, input.from, fromAddr, deps.env.TRUSTED_AUTHSERV_ID || undefined)
    ? // Collaborators can't open tickets in the app, so not by forwarding either:
      // theirs is filed as ordinary mail from them, not as a ticket for the named customer.
      await ws.first<{ id: string; name: string }>(
        `SELECT u.id, u.name FROM users u JOIN memberships m ON m.user_id = u.id AND m.workspace_id = u.workspace_id
         WHERE u.workspace_id = ?1 AND u.email = ?2 AND m.role != 'collaborator'`,
        fromAddr,
      )
    : null;
  const parsedFwd = forwarder ? parseForward(email.subject ?? '', body) : null;
  const fwd =
    parsedFwd && !(await isBlocked(ws, parsedFwd.from)) && !(await ws.first('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2', parsedFwd.from)) ? parsedFwd : null;
  if (forwarder && fwd) {
    const { ticket: fwdTicket } = await createTicket(deps, ws, w, {
      subject: fwd.subject,
      body: fwd.body,
      channel: 'email',
      contact: { email: fwd.from, name: fwd.name },
      emailMessageId: messageId,
      attachments: files,
      actor: { type: 'agent', id: forwarder.id, name: forwarder.name },
      // The customer didn't write to us just now; no auto-acknowledgement.
      acknowledge: false,
      ...(routeGroup ? { groupId: routeGroup } : {}),
    });
    await addMessage(deps, ws, w, fwdTicket, {
      body: `Forwarded by ${forwarder.name}.`,
      public: false,
      authorType: 'system',
      actor: { type: 'agent', id: forwarder.id, name: forwarder.name },
    });
    return { action: 'created', ticket: fwdTicket.number };
  }

  const { ticket: created } = await createTicket(deps, ws, w, {
    subject: (email.subject ?? '').replace(/\[#\d+\]\s*/, '').trim() || '(no subject)',
    body: body || '(empty message)',
    channel: 'email',
    contact: { email: fromAddr, name: fromName },
    emailMessageId: messageId,
    attachments: files,
    actor: { type: 'contact', name: fromName ?? fromAddr },
    acknowledge: !automated,
    automated,
    ...(markedImportant(email) ? { priority: 'high' as const } : {}),
    // Mail to a routed address (e.g. billing@) lands in that address's group.
    ...(routeGroup ? { groupId: routeGroup } : {}),
  });
  // Copied-in addresses receive every later reply, so only trust them from an authenticated sender.
  if (authenticatedSender(email, input.from, fromAddr, deps.env.TRUSTED_AUTHSERV_ID || undefined)) {
    await addCcs(ws, created.id, ccCandidates(email, input.to, w, deps.env, routed), [fromAddr]);
  }
  return { action: 'created', ticket: created.number };
}

/** Builds Deps for code running outside a request (email, cron). */
export function backgroundDeps(env: Env, ctx: ExecutionContext): Deps {
  return {
    env,
    waitUntil: (p) => ctx.waitUntil(p),
    origin: (env.PUBLIC_URL || 'https://flaredesk.invalid').replace(/\/+$/, ''),
  };
}

export async function emailHandler(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
  const r = await handleInbound(backgroundDeps(env, ctx), { from: message.from, to: message.to, raw: message.raw });
  if (r.action === 'rejected') message.setReject(r.reason ?? 'Rejected');
}
