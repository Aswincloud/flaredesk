import type { Deps, WorkspaceRow } from './context';
import { randomToken, sha256Hex } from './crypto';
import { newId, now, type Scoped } from './db';
import { sendMail } from './mailer';
import { fromAddress, getContact, getTicketById, notifyAgent, type TicketRow } from './tickets';
import { greeting, t } from './i18n';

// CSAT: when a ticket is solved the requester gets one email with "good" /
// "bad" links. Links open a confirmation form (POST records the rating), so
// mail scanners that prefetch links can't cast votes.

export interface CsatRow {
  id: string;
  workspace_id: string;
  ticket_id: string;
  rating: 'good' | 'bad' | null;
  comment: string | null;
  rated_at: number | null;
}

export const MAX_CSAT_COMMENT = 2000;

export function csatUrl(origin: string, token: string, rating?: 'good' | 'bad'): string {
  return `${origin}/csat/${token}${rating ? `?r=${rating}` : ''}`;
}

/** Sends (or re-sends, if still unanswered) the survey for a solved ticket. */
export async function sendCsatSurvey(deps: Deps, ws: Scoped, w: WorkspaceRow, ticket: TicketRow, opts: { now?: boolean } = {}): Promise<boolean> {
  if (!w.csat_enabled) return false;
  // Nobody to ask (e.g. a chat or phone contact without an address). Checked
  // before a delayed survey is scheduled too: its placeholder row would
  // otherwise be counted as "sent" in the reports without ever going out.
  const contact = await getContact(ws, ticket.contact_id);
  if (!contact?.email) return false;
  // With a delay, just record when to send; the cron sends it if the ticket is still solved.
  if (!opts.now && (w.csat_delay_hours ?? 0) > 0) {
    const existing = await ws.first<{ id: string; rated_at: number | null }>('SELECT id, rated_at FROM csat_ratings WHERE workspace_id = ?1 AND ticket_id = ?2', ticket.id);
    if (existing?.rated_at) return false;
    const at = now() + (w.csat_delay_hours ?? 0) * 3600_000;
    if (existing) {
      await ws.run('UPDATE csat_ratings SET send_after = ?2, assignee_id = ?3 WHERE workspace_id = ?1 AND id = ?4', at, ticket.assignee_id, existing.id);
    } else {
      // Placeholder token hash: the real token is created when the mail is sent.
      await ws.run(
        'INSERT INTO csat_ratings (workspace_id, id, ticket_id, contact_id, assignee_id, token_hash, created_at, send_after) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)',
        newId(),
        ticket.id,
        ticket.contact_id,
        ticket.assignee_id,
        await sha256Hex(randomToken()),
        now(),
        at,
      );
    }
    return false;
  }
  const existing = await ws.first<{ id: string; rated_at: number | null }>('SELECT id, rated_at FROM csat_ratings WHERE workspace_id = ?1 AND ticket_id = ?2', ticket.id);
  if (existing?.rated_at) return false;
  const token = randomToken();
  const hash = await sha256Hex(token);
  if (existing) {
    await ws.run('UPDATE csat_ratings SET token_hash = ?2, assignee_id = ?3, created_at = ?4, send_after = NULL WHERE workspace_id = ?1 AND id = ?5', hash, ticket.assignee_id, now(), existing.id);
  } else {
    await ws.run(
      'INSERT INTO csat_ratings (workspace_id, id, ticket_id, contact_id, assignee_id, token_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
      newId(),
      ticket.id,
      contact.id,
      ticket.assignee_id,
      hash,
      now(),
    );
  }
  await sendMail(deps.env, ws, {
    to: contact.email,
    from: fromAddress(deps.env, w),
    subject: t(w.locale, 'mail.csat_subject', { number: ticket.number, subject: ticket.subject }),
    text:
      `${greeting(w.locale, contact.name)}\n\n` +
      `${t(w.locale, 'mail.csat_body', { number: ticket.number, subject: ticket.subject, workspace: w.name })}\n\n` +
      `${t(w.locale, 'mail.csat_good')}: ${csatUrl(deps.origin, token, 'good')}\n` +
      `${t(w.locale, 'mail.csat_bad')}: ${csatUrl(deps.origin, token, 'bad')}\n\n` +
      `${t(w.locale, 'mail.csat_thanks')}\n`,
    ticketId: ticket.id,
    headers: { 'Auto-Submitted': 'auto-generated' },
  });
  return true;
}

export async function findCsat(db: D1Database, token: string): Promise<CsatRow | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  // Unscoped by necessity: the token is what identifies the workspace.
  return db
    .prepare('SELECT id, workspace_id, ticket_id, rating, comment, rated_at FROM csat_ratings WHERE token_hash = ?1')
    .bind(await sha256Hex(token))
    .first<CsatRow>();
}

export interface CsatSummary {
  good: number;
  bad: number;
  sent: number;
  /** Percentage of ratings that are good, or null without ratings. */
  score: number | null;
}

export async function csatSummary(ws: Scoped, since: number, groupId = ''): Promise<CsatSummary> {
  const r = await ws.first<{ good: number | null; bad: number | null; sent: number }>(
    `SELECT SUM(c.rating = 'good') AS good, SUM(c.rating = 'bad') AS bad, SUM(c.send_after IS NULL) AS sent
     FROM csat_ratings c JOIN tickets t ON t.workspace_id = c.workspace_id AND t.id = c.ticket_id
     WHERE c.workspace_id = ?1 AND c.created_at >= ?2 AND (?3 = '' OR t.group_id = ?3)`,
    since,
    groupId,
  );
  const good = r?.good ?? 0;
  const bad = r?.bad ?? 0;
  return { good, bad, sent: r?.sent ?? 0, score: good + bad ? Math.round((good / (good + bad)) * 100) : null };
}

/** Cron step: send delayed surveys whose time has come, if the ticket is still solved or closed. */
export async function sendDueSurveys(deps: Deps, ws: Scoped, w: WorkspaceRow, at: number): Promise<number> {
  const due = await ws.all<{ id: string; ticket_id: string }>(
    'SELECT id, ticket_id FROM csat_ratings WHERE workspace_id = ?1 AND send_after IS NOT NULL AND send_after <= ?2 AND rated_at IS NULL LIMIT 50',
    at,
  );
  let sent = 0;
  for (const d of due) {
    const ticket = await getTicketById(ws, d.ticket_id);
    // Reopened meanwhile: drop the pending survey (a new one is scheduled when it's solved again).
    if (!ticket || (ticket.status !== 'solved' && ticket.status !== 'closed')) {
      await ws.run('DELETE FROM csat_ratings WHERE workspace_id = ?1 AND id = ?2 AND rated_at IS NULL', d.id);
      continue;
    }
    // Claim first, so an overlapping run can't send a second survey.
    const claim = await ws.run('UPDATE csat_ratings SET send_after = NULL WHERE workspace_id = ?1 AND id = ?2 AND send_after IS NOT NULL', d.id);
    if (!claim.meta.changes) continue;
    if (await sendCsatSurvey(deps, ws, w, ticket, { now: true })) sent++;
  }
  return sent;
}

/** A bad rating is worth a follow-up while it's fresh: tell the assignee (or the admins). */
export async function alertBadRating(deps: Deps, ws: Scoped, w: WorkspaceRow, ticketId: string, comment: string | null): Promise<void> {
  const ticket = await getTicketById(ws, ticketId);
  if (!ticket) return;
  const { notifyChat, ticketLink, chatEscape } = await import('./chat');
  notifyChat(deps, w, 'csat', `:thumbsdown: Bad rating on ${ticketLink(deps, ticket.number, ticket.subject)}${comment ? `: "${chatEscape(comment.slice(0, 300))}"` : ''}`);
  const to = ticket.assignee_id
    ? [ticket.assignee_id]
    : (await ws.all<{ user_id: string }>("SELECT user_id FROM memberships WHERE workspace_id = ?1 AND role IN ('owner','admin')")).map((m) => m.user_id);
  for (const userId of to) {
    await notifyAgent(deps, ws, w, userId, ticket, 'Bad rating on', comment ? `The requester rated it bad: "${comment.slice(0, 500)}"` : 'The requester rated it bad.', 'csat');
  }
}
