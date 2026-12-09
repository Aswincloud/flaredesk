import type { Actor } from './audit';
import type { Deps, WorkspaceRow } from './context';
import { randomToken } from './crypto';
import { newId, now, type Scoped } from './db';
import { sendMail } from './mailer';
import { addMessage, fromAddress, inboundAddress, ticketSubject, type TicketRow } from './tickets';

// Side conversations: an agent emails a third party (vendor, another team)
// from a ticket. The mail's Reply-To is a plus-address carrying a random
// token, so their answer comes back to the ticket as an internal note and is
// never shown to the requester.

export interface SideRow {
  id: string;
  token: string;
  email: string;
  created_at: number;
}

export const SIDE_PREFIX = 'side-';

export function sideReplyAddress(deps: Deps, w: WorkspaceRow, token: string): string {
  const [local, domain] = inboundAddress(deps.env, w).split('@');
  return `${local}+${SIDE_PREFIX}${token}@${domain}`;
}

export async function startSideConversation(deps: Deps, ws: Scoped, w: WorkspaceRow, ticket: TicketRow, to: string, text: string, actor: Actor): Promise<void> {
  // Lowercase alphanumerics only: mail systems may lowercase the local part,
  // and our recipient parsing does too. ~120 bits of randomness remain.
  const token = randomToken(24).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  await ws.run(
    'INSERT INTO side_threads (workspace_id, id, ticket_id, token, email, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    newId(),
    ticket.id,
    token,
    to,
    actor.id ?? null,
    now(),
  );
  await sendMail(deps.env, ws, {
    to,
    from: fromAddress(deps.env, w),
    replyTo: sideReplyAddress(deps, w, token),
    subject: ticketSubject(ticket),
    // Replies that go to From instead of Reply-To still find the thread via this id.
    headers: { 'Message-ID': `<side-${token}@${inboundAddress(deps.env, w).split('@')[1]}>` },
    text: `${text}\n\n--\nSent by ${actor.name ?? 'an agent'} at ${w.name} about request #${ticket.number}. Reply to this email to answer.\n`,
    ticketId: ticket.id,
  });
  await addMessage(deps, ws, w, ticket, { body: `Emailed ${to}:\n\n${text}`, public: false, authorType: 'agent', actor });
}

export async function sideThreadByToken(ws: Scoped, token: string): Promise<{ ticket_id: string; email: string; created_by: string | null } | null> {
  if (!/^[a-z0-9]{16,64}$/.test(token)) return null;
  return ws.first<{ ticket_id: string; email: string; created_by: string | null }>(
    'SELECT ticket_id, email, created_by FROM side_threads WHERE workspace_id = ?1 AND token = ?2',
    token,
  );
}

export async function listSideThreads(ws: Scoped, ticketId: string): Promise<SideRow[]> {
  return ws.all<SideRow>('SELECT id, token, email, created_at FROM side_threads WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at', ticketId);
}
