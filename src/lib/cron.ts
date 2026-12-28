import { auditStmt, SYSTEM } from './audit';
import type { Deps, WorkspaceRow } from './context';
import { now, scoped, type Scoped } from './db';
import { publish } from './hub';
import { sendMail } from './mailer';
import { deleteTickets, fromAddress, slaState, ticketSubject, type TicketRow } from './tickets';
import { emitWebhook, retryDueDeliveries } from './webhooks';
import { wakeSnoozed } from './snooze';
import { notificationStmt, wantsEmail } from './notify';
import { backupWorkspace } from './backup';
import { sendDue } from './scheduled';
import { sendDueSurveys } from './csat';
import { notifyChat, ticketLink } from './chat';
import { sendDigests } from './digest';
import { PORTAL_EXPIRED_KEEP_MS } from './portal';

// Runs every 5 minutes (wrangler.jsonc `triggers.crons`). Each step is
// bounded so one busy workspace can't push the invocation over its limits.

export interface CronReport {
  digests: number;
  idleRules: number;
  breached: number;
  autoClosed: number;
  webhookRetries: number;
  woken: number;
  backups: number;
  warned: number;
  purged: number;
  scheduled: number;
  surveys: number;
}

const DAY = 24 * 3600 * 1000;

async function markBreaches(deps: Deps, ws: Scoped, w: WorkspaceRow, t: number): Promise<number> {
  const due = await ws.all<TicketRow>(
    `SELECT * FROM tickets WHERE workspace_id = ?1 AND status NOT IN ('solved','closed') AND sla_breached_at IS NULL
       AND ((first_responded_at IS NULL AND first_response_due_at < ?2) OR (resolution_due_at < ?2 AND sla_paused_at IS NULL))
     ORDER BY created_at LIMIT 100`,
    t,
  );
  if (!due.length) return 0;
  const admins = await ws.all<{ id: string; email: string; email_off: string | null }>(
    "SELECT u.id, u.email, u.email_off FROM users u JOIN memberships m ON m.user_id = u.id AND m.workspace_id = u.workspace_id WHERE u.workspace_id = ?1 AND m.role IN ('owner','admin')",
  );
  for (const ticket of due) {
    const s = slaState(ticket, t);
    const which = s.kind === 'overdue' ? s.which : 'SLA';
    await ws.batch([
      ws.prepare('UPDATE tickets SET sla_breached_at = ?2 WHERE workspace_id = ?1 AND id = ?3', t, ticket.id),
      auditStmt(ws, ticket.id, SYSTEM, 'sla.breached', which),
    ]);
    // The assignee owns the breach; unassigned tickets go to the admins.
    const recipients = ticket.assignee_id
      ? await ws.all<{ id: string; email: string; email_off: string | null }>('SELECT id, email, email_off FROM users WHERE workspace_id = ?1 AND id = ?2', ticket.assignee_id)
      : admins;
    if (recipients.length) await ws.batch(recipients.map((r) => notificationStmt(ws, r.id, ticket.id, 'sla', `SLA breached (${which}) on #${ticket.number}: ${ticket.subject}`)));
    for (const r of recipients.filter((x) => wantsEmail(x.email_off, 'sla'))) {
      await sendMail(deps.env, ws, {
        to: r.email,
        from: fromAddress(deps.env, w),
        subject: `SLA breached (${which}): ${ticketSubject(ticket)}`,
        text: `The ${which} target for ticket #${ticket.number} has passed.\n\n${deps.origin}/tickets/${ticket.number}\n`,
        ticketId: ticket.id,
      });
    }
    await emitWebhook(deps, ws, 'sla.breached', { ticket: { id: ticket.id, number: ticket.number }, target: s.kind === 'overdue' ? s.which : null });
    // Escalation rules ("when SLA is breached → assign to lead, raise priority").
    try {
      const { runRules } = await import('./rules');
      await runRules(deps, ws, w, { ...ticket, sla_breached_at: t }, 'breached');
    } catch (e) {
      console.error('breach rules failed', ticket.id, e);
    }
    deps.waitUntil(publish(deps.env, ws.workspaceId, { type: 'ticket.updated', ticket: ticket.number }));
    notifyChat(deps, w, 'sla', `:rotating_light: SLA breached (${which}) on ${ticketLink(deps, ticket.number, ticket.subject)}`);
  }
  return due.length;
}

export const WARN_BEFORE = 30 * 60 * 1000;

/**
 * Heads-up to the assignee shortly before the next SLA target. `sla_warned_for`
 * remembers which due time was announced, so a changed target (priority
 * change, first response given) can warn again but nothing warns twice.
 */
async function warnSoonDue(deps: Deps, ws: Scoped, w: WorkspaceRow, t: number): Promise<number> {
  // Paused tickets (pending / on hold) have no running resolution target.
  // The same target slaState() shows on the ticket: the first response while
  // one is owed and has a target, else the resolution. (A policy may set only
  // a resolution time; its tickets must not wait for a reply to be warned.)
  const due = `CASE WHEN first_responded_at IS NULL AND first_response_due_at IS NOT NULL THEN first_response_due_at WHEN sla_paused_at IS NULL THEN resolution_due_at END`;
  const rows = await ws.all<TicketRow & { due: number }>(
    `SELECT *, ${due} AS due FROM tickets WHERE workspace_id = ?1 AND status NOT IN ('solved','closed') AND assignee_id IS NOT NULL
       AND (snoozed_until IS NULL OR snoozed_until <= ?2)
       AND ${due} > ?2 AND ${due} <= ?3 AND (sla_warned_for IS NULL OR sla_warned_for != ${due})
     LIMIT 100`,
    t,
    t + WARN_BEFORE,
  );
  for (const ticket of rows) {
    const which = !ticket.first_responded_at && ticket.first_response_due_at ? 'First response' : 'Resolution';
    const mins = Math.max(1, Math.round((ticket.due - t) / 60000));
    await ws.batch([
      ws.prepare('UPDATE tickets SET sla_warned_for = ?2 WHERE workspace_id = ?1 AND id = ?3', ticket.due, ticket.id),
      notificationStmt(ws, ticket.assignee_id!, ticket.id, 'sla', `${which} due in ${mins} min on #${ticket.number}: ${ticket.subject}`),
    ]);
    const u = await ws.first<{ email: string; email_off: string | null }>('SELECT email, email_off FROM users WHERE workspace_id = ?1 AND id = ?2', ticket.assignee_id);
    if (u && wantsEmail(u.email_off, 'sla')) {
      await sendMail(deps.env, ws, {
        to: u.email,
        from: fromAddress(deps.env, w),
        subject: `${which} due in ${mins} min: ${ticketSubject(ticket)}`,
        text: `${which} target for ticket #${ticket.number} is due in about ${mins} minutes.\n\n${deps.origin}/tickets/${ticket.number}\n`,
        ticketId: ticket.id,
      });
    }
  }
  return rows.length;
}

/** Retention policy: permanently delete closed tickets older than the workspace's limit (bounded per run). */
async function purgeOld(deps: Deps, ws: Scoped, w: WorkspaceRow, t: number): Promise<number> {
  if (!w.retention_days || w.retention_days <= 0) return 0;
  const rows = await ws.all<{ id: string }>(
    "SELECT id FROM tickets WHERE workspace_id = ?1 AND status = 'closed' AND updated_at < ?2 LIMIT 100",
    t - w.retention_days * DAY,
  );
  if (!rows.length) return 0;
  const n = await deleteTickets(
    deps.env,
    ws,
    rows.map((r) => r.id),
    { deps, reason: 'retention' },
  );
  await auditStmt(ws, null, SYSTEM, 'retention.purge', `${n} closed tickets older than ${w.retention_days} days`).run();
  return n;
}

async function autoClose(deps: Deps, ws: Scoped, w: WorkspaceRow, t: number): Promise<number> {
  if (!w.auto_close_days || w.auto_close_days <= 0) return 0;
  const cutoff = t - w.auto_close_days * DAY;
  const rows = await ws.all<{ id: string; number: number }>(
    "SELECT id, number FROM tickets WHERE workspace_id = ?1 AND status = 'solved' AND solved_at < ?2 LIMIT 200",
    cutoff,
  );
  if (!rows.length) return 0;
  await ws.batch(
    rows.flatMap((r) => [
      ws.prepare("UPDATE tickets SET status = 'closed', updated_at = ?2 WHERE workspace_id = ?1 AND id = ?3", t, r.id),
      auditStmt(ws, r.id, SYSTEM, 'auto.closed', `solved for ${w.auto_close_days}+ days`),
    ]),
  );
  return rows.length;
}

/**
 * Each run starts at a different workspace (rotating every 5-minute tick) and
 * handles at most 500. With a fixed order, one busy workspace near the front
 * could spend the invocation's D1/subrequest budget on every run and starve
 * everyone after it, and workspaces past #500 would never be served.
 */
export function cronOrder<T>(list: T[], t: number, max = 500): T[] {
  if (!list.length) return list;
  const start = Math.floor(t / 300_000) % list.length;
  return list.slice(start).concat(list.slice(0, start)).slice(0, max);
}

export async function runCron(deps: Deps, t = now()): Promise<CronReport> {
  const report: CronReport = { breached: 0, autoClosed: 0, webhookRetries: 0, woken: 0, backups: 0, warned: 0, purged: 0, scheduled: 0, surveys: 0, digests: 0, idleRules: 0 };
  // Unscoped by necessity: the cron walks every workspace, then scopes per workspace.
  const all = await deps.env.DB.prepare('SELECT * FROM workspaces ORDER BY created_at').all<WorkspaceRow>();
  const workspaces = { results: cronOrder(all.results, t) };
  for (const w of workspaces.results) {
    const ws = scoped(deps.env.DB, w.id);
    try {
      report.warned += await warnSoonDue(deps, ws, w, t);
      report.breached += await markBreaches(deps, ws, w, t);
      report.autoClosed += await autoClose(deps, ws, w, t);
      report.webhookRetries += await retryDueDeliveries(ws);
      report.woken += await wakeSnoozed(deps, ws, w, t);
      report.scheduled += await sendDue(deps, ws, w, t);
      report.surveys += await sendDueSurveys(deps, ws, w, t);
      report.purged += await purgeOld(deps, ws, w, t);
      report.digests += await sendDigests(deps, ws, w, t);
      report.idleRules += await (await import('./rules')).runIdleRules(deps, ws, w, t);
    } catch (e) {
      // One broken workspace must not stop the others.
      console.error('cron failed for workspace', w.id, e);
    }
  }
  // Backups last, one per run, each isolated: the SLA, snooze and webhook work
  // above must never wait on (or die with) a large export. Over a day the
  // 5-minute cron reaches every workspace; a failed one is retried next run.
  for (const w of workspaces.results) {
    try {
      if (await backupWorkspace(deps.env, scoped(deps.env.DB, w.id), w, t)) {
        report.backups++;
        break;
      }
    } catch (e) {
      console.error('backup failed for workspace', w.id, e);
    }
  }
  // Housekeeping across all workspaces: expired sessions/tokens and stale rate-limit windows.
  await deps.env.DB.batch([
    deps.env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?1').bind(t),
    // Expired portal links stay a while longer (they open nothing) so the
    // "link expired" page can send the customer to the right help desk.
    deps.env.DB.prepare('DELETE FROM portal_tokens WHERE expires_at < ?1').bind(t - PORTAL_EXPIRED_KEEP_MS),
    deps.env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?1').bind(t - DAY),
    deps.env.DB.prepare('DELETE FROM password_resets WHERE expires_at < ?1').bind(t - DAY),
    deps.env.DB.prepare('DELETE FROM login_challenges WHERE expires_at < ?1').bind(t),
    deps.env.DB.prepare('DELETE FROM sso_used_nonces WHERE expires_at < ?1').bind(t),
  ]);
  return report;
}
