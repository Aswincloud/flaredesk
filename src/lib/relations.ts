import type { Actor } from './audit';
import { auditStmt } from './audit';
import type { Deps, WorkspaceRow } from './context';
import { newId, now, type Scoped } from './db';
import { addCcs, listCcs } from './ccs';
import { addMessage, createTicket, getContact, getTicketById, ticketTags, updateTicket, type MessageRow, type TicketRow } from './tickets';

// Merge, split and "related" links between tickets of one workspace.

export type LinkKind = 'related' | 'merged_into' | 'split_from';

export interface LinkView {
  id: string;
  kind: LinkKind;
  /** 'out' when this ticket is `ticket_id` in the row (e.g. it was merged into the other). */
  direction: 'out' | 'in';
  number: number;
  subject: string;
  status: string;
}

export async function listLinks(ws: Scoped, ticketId: string): Promise<LinkView[]> {
  return ws.all<LinkView>(
    `SELECT l.id, l.kind, CASE WHEN l.ticket_id = ?2 THEN 'out' ELSE 'in' END AS direction, t.number, t.subject, t.status
     FROM ticket_links l
     JOIN tickets t ON t.workspace_id = l.workspace_id AND t.id = CASE WHEN l.ticket_id = ?2 THEN l.other_id ELSE l.ticket_id END
     WHERE l.workspace_id = ?1 AND (l.ticket_id = ?2 OR l.other_id = ?2)
     ORDER BY l.created_at DESC LIMIT 50`,
    ticketId,
  );
}

function linkStmt(ws: Scoped, from: string, to: string, kind: LinkKind): D1PreparedStatement {
  return ws.prepare('INSERT OR IGNORE INTO ticket_links (workspace_id, id, ticket_id, other_id, kind, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)', newId(), from, to, kind, now());
}

export async function linkRelated(ws: Scoped, a: TicketRow, b: TicketRow, actor: Actor): Promise<string | null> {
  if (a.id === b.id) return 'A ticket cannot be linked to itself.';
  const existing = await ws.first(
    "SELECT id FROM ticket_links WHERE workspace_id = ?1 AND kind = 'related' AND ((ticket_id = ?2 AND other_id = ?3) OR (ticket_id = ?3 AND other_id = ?2))",
    a.id,
    b.id,
  );
  if (existing) return null;
  await ws.batch([linkStmt(ws, a.id, b.id, 'related'), auditStmt(ws, a.id, actor, 'link', `related to #${b.number}`), auditStmt(ws, b.id, actor, 'link', `related to #${a.number}`)]);
  return null;
}

export async function unlink(ws: Scoped, ticket: TicketRow, linkId: string, actor: Actor): Promise<boolean> {
  // Only `related` links can be removed; merge/split history stays.
  const r = await ws.run("DELETE FROM ticket_links WHERE workspace_id = ?1 AND id = ?2 AND kind = 'related' AND (ticket_id = ?3 OR other_id = ?3)", linkId, ticket.id);
  if (!r.meta.changes) return false;
  await auditStmt(ws, ticket.id, actor, 'unlink').run();
  return true;
}

/** Follows merge links so mail addressed to a merged ticket reaches the survivor. */
export async function followMerges(ws: Scoped, ticket: TicketRow): Promise<TicketRow> {
  let t = ticket;
  for (let i = 0; i < 5; i++) {
    const l = await ws.first<{ other_id: string }>("SELECT other_id FROM ticket_links WHERE workspace_id = ?1 AND ticket_id = ?2 AND kind = 'merged_into'", t.id);
    if (!l) break;
    const next = await getTicketById(ws, l.other_id);
    if (!next) break;
    t = next;
  }
  return t;
}

/**
 * Moves every message and attachment of `source` into `target`, copies tags,
 * leaves a note on both and closes `source`. Message-IDs move with the messages,
 * so later email replies to the old thread land on `target`.
 */
export async function mergeTickets(deps: Deps, ws: Scoped, w: WorkspaceRow, source: TicketRow, requested: TicketRow, actor: Actor): Promise<string | null> {
  // Merging into a ticket that was itself merged means merging into its survivor.
  const target = await followMerges(ws, requested);
  if (source.id === target.id) return 'A ticket cannot be merged into itself.';
  if (await ws.first("SELECT id FROM ticket_links WHERE workspace_id = ?1 AND ticket_id = ?2 AND kind = 'merged_into'", source.id)) {
    return `#${source.number} was already merged.`;
  }
  if ((await followMerges(ws, target)).id === source.id) return 'That would create a merge loop.';
  const tags = await ticketTags(ws, source.id);
  // Different requesters: the target's requester sees every public message on
  // the portal, so the moved messages become internal notes rather than
  // exposing one customer's conversation (and files) to another.
  const otherRequester = source.contact_id !== target.contact_id;
  // Same requester on paper, but the target came from the web form and nobody
  // has proven they own that address: its portal link mustn't gain the real
  // customer's history.
  const unverified = (t: TicketRow) => t.channel === 'web' && !t.requester_verified;
  const unverifiedTarget = !otherRequester && unverified(target) && !unverified(source);
  const hide = otherRequester || unverifiedTarget;
  const followers = await ws.all<{ user_id: string; created_at: number }>('SELECT user_id, created_at FROM ticket_followers WHERE workspace_id = ?1 AND ticket_id = ?2 LIMIT 100', source.id);
  await ws.batch([
    ws.prepare(
      'UPDATE messages SET ticket_id = ?2, public = CASE WHEN ?4 = 1 THEN 0 ELSE public END WHERE workspace_id = ?1 AND ticket_id = ?3',
      target.id,
      source.id,
      hide ? 1 : 0,
    ),
    ws.prepare('UPDATE attachments SET ticket_id = ?2 WHERE workspace_id = ?1 AND ticket_id = ?3', target.id, source.id),
    ...tags.map((tag) => ws.prepare('INSERT OR IGNORE INTO ticket_tags (workspace_id, ticket_id, tag) VALUES (?1, ?2, ?3)', target.id, tag)),
    // The team's own records follow the conversation: who is watching it and
    // the time already logged against it.
    ...followers.map((f) => ws.prepare('INSERT OR IGNORE INTO ticket_followers (workspace_id, ticket_id, user_id, created_at) VALUES (?1, ?2, ?3, ?4)', target.id, f.user_id, f.created_at)),
    ws.prepare('UPDATE time_entries SET ticket_id = ?2 WHERE workspace_id = ?1 AND ticket_id = ?3', target.id, source.id),
    // Messages waiting to be sent would be dropped when the source closes.
    // Internal notes always move; a customer reply moves only when it would
    // still reach the customer it was written for.
    ws.prepare('UPDATE scheduled_messages SET ticket_id = ?2 WHERE workspace_id = ?1 AND ticket_id = ?3 AND (public = 0 OR ?4 = 0)', target.id, source.id, hide ? 1 : 0),
    linkStmt(ws, source.id, target.id, 'merged_into'),
    auditStmt(ws, source.id, actor, 'merge', `into #${target.number}`),
    auditStmt(ws, target.id, actor, 'merge', `#${source.number} merged in`),
  ]);
  // People copied on the source keep getting replies, unless its messages
  // were hidden from this ticket's requester (then they are strangers here).
  if (!hide) {
    const targetContact = await getContact(ws, target.contact_id);
    await addCcs(ws, target.id, await listCcs(ws, source.id), [targetContact?.email ?? '']);
  }
  // Replies scheduled for the other requester can't be sent from here: keep
  // the text for the team instead of losing it when the source closes.
  const stranded = await ws.all<{ id: string; author_name: string; body: string }>('SELECT id, author_name, body FROM scheduled_messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY send_at', source.id);
  for (const m of stranded) {
    const claim = await ws.run('DELETE FROM scheduled_messages WHERE workspace_id = ?1 AND id = ?2', m.id);
    if (!claim.meta.changes) continue;
    await addMessage(deps, ws, w, target, {
      body: `A reply ${m.author_name} had scheduled on #${source.number} was cancelled by the merge and not sent:\n\n${m.body}`,
      public: false,
      authorType: 'system',
      actor,
    });
  }
  const sourceContact = source.contact_id !== target.contact_id ? await getContact(ws, source.contact_id) : null;
  await addMessage(deps, ws, w, target, {
    body:
      `Ticket #${source.number} "${source.subject}" was merged into this ticket by ${actor.name ?? 'an agent'}.` +
      (otherRequester
        ? `\nIt had a different requester${sourceContact?.email ? ` (${sourceContact.email})` : ''}, so its messages were moved as internal notes: this ticket's requester can't see them, and that requester won't receive replies sent here.`
        : unverifiedTarget
          ? `\nThis ticket came from the web form and its sender isn't verified, so the merged messages were moved as internal notes.`
          : ''),
    public: false,
    authorType: 'system',
    actor,
  });
  const { ticket: closedSource } = await addMessage(deps, ws, w, source, {
    body: `Merged into #${target.number} "${target.subject}". Continue the conversation there.`,
    public: false,
    authorType: 'system',
    actor,
  });
  if (closedSource.status !== 'closed') await updateTicket(deps, ws, w, closedSource, { status: 'closed' }, actor);
  return null;
}

/**
 * Turns one message into a new ticket (same requester), moving its attachments
 * and Message-ID so replies to that email continue on the new ticket.
 */
export async function splitMessage(deps: Deps, ws: Scoped, w: WorkspaceRow, ticket: TicketRow, messageId: string, actor: Actor): Promise<TicketRow | string> {
  const msg = await ws.first<MessageRow>('SELECT * FROM messages WHERE workspace_id = ?1 AND id = ?2 AND ticket_id = ?3', messageId, ticket.id);
  if (!msg) return 'Message not found.';
  if (msg.author_type === 'system') return 'System messages cannot be split.';
  const count = await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2', ticket.id);
  if ((count?.n ?? 0) < 2) return 'A ticket with a single message cannot be split.';
  const contact = await getContact(ws, ticket.contact_id);
  const { ticket: created, message: first } = await createTicket(deps, ws, w, {
    subject: `${ticket.subject} (split from #${ticket.number})`,
    body: msg.body_text,
    channel: ticket.channel,
    contact: { email: contact?.email ?? null, name: contact?.name ?? null },
    priority: ticket.priority,
    tags: await ticketTags(ws, ticket.id),
    actor,
    authorType: msg.author_type === 'contact' ? 'contact' : 'agent',
    acknowledge: false,
    // An internal note must stay internal in webhooks and triage too.
    internal: !msg.public,
    // Same requester, same proof: a split must not bring the warning back.
    requesterVerified: !!ticket.requester_verified,
  });
  await ws.batch([
    ws.prepare(
      'UPDATE messages SET email_message_id = ?2, created_at = ?3, public = ?4, author_name = ?5, author_id = ?6 WHERE workspace_id = ?1 AND id = ?7',
      msg.email_message_id,
      msg.created_at,
      msg.public,
      msg.author_name,
      msg.author_id,
      first.id,
    ),
    ws.prepare('UPDATE attachments SET ticket_id = ?2, message_id = ?3 WHERE workspace_id = ?1 AND message_id = ?4', created.id, first.id, msg.id),
    ws.prepare('DELETE FROM messages WHERE workspace_id = ?1 AND id = ?2', msg.id),
    linkStmt(ws, created.id, ticket.id, 'split_from'),
    auditStmt(ws, ticket.id, actor, 'split', `message moved to #${created.number}`),
    auditStmt(ws, created.id, actor, 'split', `from #${ticket.number}`),
  ]);
  await addMessage(deps, ws, w, ticket, {
    body: `A message was split out into #${created.number} by ${actor.name ?? 'an agent'}.`,
    public: false,
    authorType: 'system',
    actor,
  });
  return created;
}
