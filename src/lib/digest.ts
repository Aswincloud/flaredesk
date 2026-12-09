import type { Deps, WorkspaceRow } from './context';
import type { Scoped } from './db';
import { localDate, localParts, parseSchedule } from './hours';
import { sendMail } from './mailer';
import { fromAddress } from './tickets';

// The daily summary: an opt-in morning email per agent with their queue and
// what changed in the last day, so people who live in their inbox still see
// overdue work. One send per workspace per local day, claimed atomically so
// overlapping cron runs can't double-send.

const DAY = 86_400_000;
export const DIGEST_HOUR = 8;

export async function sendDigests(deps: Deps, ws: Scoped, w: WorkspaceRow, t: number): Promise<number> {
  const tz = parseSchedule(w.business_hours)?.tz ?? 'UTC';
  if (localParts(t, tz).minute < DIGEST_HOUR * 60) return 0;
  const today = localDate(t, tz);
  if (w.digest_sent_on === today) return 0;
  const claim = await ws.run('UPDATE workspaces SET digest_sent_on = ?2 WHERE workspace_id = ?1 AND (digest_sent_on IS NULL OR digest_sent_on != ?2)', today);
  if (!claim.meta.changes) return 0;

  const users = await ws.all<{ id: string; name: string; email: string }>(
    `SELECT u.id, u.name, u.email FROM users u JOIN memberships m ON m.workspace_id = u.workspace_id AND m.user_id = u.id
     WHERE u.workspace_id = ?1 AND u.digest = 1 LIMIT 100`,
  );
  if (!users.length) return 0;
  const since = t - DAY;
  const totals = await ws.first<{ created: number; solved: number; unassigned: number; overdue: number }>(
    `SELECT SUM(created_at >= ?2) AS created, SUM(solved_at >= ?2) AS solved,
            SUM(assignee_id IS NULL AND status IN ('new','open')) AS unassigned,
            SUM(status IN ('new','open') AND ((first_response_due_at < ?3 AND first_responded_at IS NULL) OR resolution_due_at < ?3)) AS overdue
     FROM tickets WHERE workspace_id = ?1 AND (created_at >= ?2 OR solved_at >= ?2 OR status IN ('new','open','pending','on_hold'))`,
    since,
    t,
  );
  let sent = 0;
  for (const u of users) {
    const mine = await ws.all<{ number: number; subject: string; status: string; overdue: number }>(
      `SELECT number, subject, status,
              (status IN ('new','open') AND ((first_response_due_at < ?3 AND first_responded_at IS NULL) OR resolution_due_at < ?3)) AS overdue
       FROM tickets WHERE workspace_id = ?1 AND assignee_id = ?2 AND status IN ('new','open','pending','on_hold')
       ORDER BY overdue DESC, updated_at ASC LIMIT 10`,
      u.id,
      t,
    );
    const open = await ws.first<{ n: number }>("SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND assignee_id = ?2 AND status IN ('new','open','pending','on_hold')", u.id);
    const lines = mine.map((m) => `${m.overdue ? '⚠ ' : '  '}#${m.number} ${m.subject} [${m.status}]\n    ${deps.origin}/tickets/${m.number}`);
    const text =
      `Good morning ${u.name.split(' ')[0]},\n\n` +
      `Your queue in ${w.name}: ${open?.n ?? 0} open ticket(s).\n` +
      (lines.length ? `\n${lines.join('\n')}\n` : '\nNothing assigned to you. 🎉\n') +
      `\nLast 24 hours: ${totals?.created ?? 0} new, ${totals?.solved ?? 0} solved.` +
      `\nRight now: ${totals?.unassigned ?? 0} unassigned, ${totals?.overdue ?? 0} overdue.\n\n` +
      `Open your overview: ${deps.origin}/overview\n` +
      `Turn this email off under Account → Email notifications: ${deps.origin}/account\n`;
    await sendMail(deps.env, ws, {
      to: u.email,
      from: fromAddress(deps.env, w),
      subject: `[${w.name}] Daily summary for ${today}`,
      text,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    sent++;
  }
  return sent;
}
