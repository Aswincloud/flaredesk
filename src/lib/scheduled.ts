import { SYSTEM, type Actor } from './audit';
import { notificationStmt } from './notify';
import type { Deps, WorkspaceRow } from './context';
import { newId, now, type Scoped } from './db';
import { addMessage, getTicketById, isStatus, updateTicket } from './tickets';

// "Send later": a reply or note stored with a send time; the 5-minute cron
// posts it as the agent who wrote it. Attachments aren't supported (they'd
// have to sit in R2 unattached until then).

export interface ScheduledRow {
  id: string;
  ticket_id: string;
  author_id: string;
  author_name: string;
  body: string;
  public: number;
  status_after: string | null;
  send_at: number;
}

export async function scheduleMessage(
  ws: Scoped,
  ticketId: string,
  actor: { id: string; name: string },
  body: string,
  isPublic: boolean,
  statusAfter: string | null,
  sendAt: number,
): Promise<void> {
  await ws.run(
    'INSERT INTO scheduled_messages (workspace_id, id, ticket_id, author_id, author_name, body, public, status_after, send_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)',
    newId(),
    ticketId,
    actor.id,
    actor.name,
    body,
    isPublic ? 1 : 0,
    statusAfter,
    sendAt,
    now(),
  );
}

export async function listScheduled(ws: Scoped, ticketId: string): Promise<ScheduledRow[]> {
  return ws.all<ScheduledRow>('SELECT * FROM scheduled_messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY send_at', ticketId);
}

/** Cron step: send what's due. Closed tickets drop their scheduled messages. */
export async function sendDue(deps: Deps, ws: Scoped, w: WorkspaceRow, at: number): Promise<number> {
  // Only messages whose author is still on the team.
  const due = await ws.all<ScheduledRow>(
    `SELECT s.* FROM scheduled_messages s JOIN memberships m ON m.workspace_id = s.workspace_id AND m.user_id = s.author_id
     WHERE s.workspace_id = ?1 AND s.send_at <= ?2 ORDER BY s.send_at LIMIT 50`,
    at,
  );
  let sent = 0;
  for (const m of due) {
    // Claim first, so an overlapping run can't send it twice.
    const claim = await ws.run('DELETE FROM scheduled_messages WHERE workspace_id = ?1 AND id = ?2', m.id);
    if (!claim.meta.changes) continue;
    const ticket = await getTicketById(ws, m.ticket_id);
    if (!ticket) continue;
    const actor: Actor = { type: 'agent', id: m.author_id, name: m.author_name };
    if (ticket.status === 'closed') {
      // Not sent, but not thrown away unseen either: the text stays on the
      // ticket and its author is told.
      try {
        await addMessage(deps, ws, w, ticket, {
          body: `A ${m.public ? 'reply' : 'note'} ${m.author_name} had scheduled was not sent because the ticket is closed:\n\n${m.body}`,
          public: false,
          authorType: 'system',
          actor: SYSTEM,
        });
        await notificationStmt(ws, m.author_id, ticket.id, 'reply', `Your scheduled ${m.public ? 'reply' : 'note'} on #${ticket.number} was not sent: the ticket is closed.`).run();
      } catch (e) {
        console.error('scheduled message on a closed ticket could not be recorded', m.id, e);
      }
      continue;
    }
    try {
      const r = await addMessage(deps, ws, w, ticket, { body: m.body, public: !!m.public, authorType: 'agent', actor });
      sent++;
      // The message is out: a failing status change must not put it back in
      // the queue, or the customer would be mailed the same reply again.
      if (m.status_after && isStatus(m.status_after)) {
        try {
          await updateTicket(deps, ws, w, r.ticket, { status: m.status_after }, actor);
        } catch (e) {
          console.error('scheduled status change failed', m.id, e);
        }
      }
    } catch (e) {
      // Put it back (retried next run) rather than losing the agent's message.
      console.error('scheduled send failed', m.id, e);
      await ws.run(
        'INSERT OR IGNORE INTO scheduled_messages (workspace_id, id, ticket_id, author_id, author_name, body, public, status_after, send_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)',
        m.id,
        m.ticket_id,
        m.author_id,
        m.author_name,
        m.body,
        m.public,
        m.status_after,
        at + 5 * 60 * 1000,
        now(),
      );
    }
  }
  return sent;
}
