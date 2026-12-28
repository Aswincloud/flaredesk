import { auditStmt, SYSTEM, type Actor } from './audit';
import type { Deps, WorkspaceRow } from './context';
import type { Scoped } from './db';
import { publish } from './hub';
import { addMessage, updateTicket, type TicketRow } from './tickets';
import { localMorning, parseSchedule, validTimeZone } from './hours';

// Snooze parks a ticket as `pending` until a time; the 5-minute cron wakes it
// (status open + a note). A requester reply or any manual status change ends
// the snooze early.

const HOUR = 3600 * 1000;
export const SNOOZE_PRESETS: Record<string, string> = {
  '4h': '4 hours',
  '1d': 'Tomorrow',
  '3d': '3 days',
  '1w': '1 week',
};

/**
 * Resolves a preset to a wake-up time. Day presets wake at 08:00 so tickets
 * return at the start of a day: the team's day when the workspace has
 * business hours (their time zone), else 08:00 UTC.
 */
export function snoozeUntil(preset: string, at = Date.now(), tz = 'UTC'): number | null {
  if (preset === '4h') return at + 4 * HOUR;
  const days = preset === '1d' ? 1 : preset === '3d' ? 3 : preset === '1w' ? 7 : 0;
  if (!days) return null;
  if (tz !== 'UTC' && validTimeZone(tz)) return localMorning(at, days, 8, tz);
  const d = new Date(at + days * 24 * HOUR);
  d.setUTCHours(8, 0, 0, 0);
  return d.getTime();
}

/** The time zone the workspace keeps its business hours in, or UTC without any. */
export function workspaceTimeZone(w: Pick<WorkspaceRow, 'business_hours'>): string {
  return parseSchedule(w.business_hours)?.tz ?? 'UTC';
}

export async function snoozeTicket(deps: Deps, ws: Scoped, w: WorkspaceRow, ticket: TicketRow, until: number, actor: Actor): Promise<TicketRow> {
  let t = ticket;
  if (t.status !== 'pending') t = await updateTicket(deps, ws, w, t, { status: 'pending' }, actor);
  await ws.batch([
    ws.prepare('UPDATE tickets SET snoozed_until = ?2 WHERE workspace_id = ?1 AND id = ?3', until, t.id),
    auditStmt(ws, t.id, actor, 'snooze', new Date(until).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'),
  ]);
  deps.waitUntil(publish(deps.env, ws.workspaceId, { type: 'ticket.updated', ticket: t.number }));
  return { ...t, snoozed_until: until };
}

/** Wakes a ticket now, exactly like the cron would: back to open, snooze cleared. */
export async function unsnooze(deps: Deps, ws: Scoped, w: WorkspaceRow, ticket: TicketRow, actor: Actor): Promise<void> {
  await auditStmt(ws, ticket.id, actor, 'unsnooze').run();
  if (ticket.status === 'pending') {
    await updateTicket(deps, ws, w, ticket, { status: 'open' }, actor);
  } else {
    await ws.run('UPDATE tickets SET snoozed_until = NULL WHERE workspace_id = ?1 AND id = ?2', ticket.id);
    deps.waitUntil(publish(deps.env, ws.workspaceId, { type: 'ticket.updated', ticket: ticket.number }));
  }
}

/** Cron step: reopen tickets whose snooze has ended. */
export async function wakeSnoozed(deps: Deps, ws: Scoped, w: WorkspaceRow, at: number): Promise<number> {
  const due = await ws.all<TicketRow>(
    "SELECT * FROM tickets WHERE workspace_id = ?1 AND snoozed_until IS NOT NULL AND snoozed_until <= ?2 AND status NOT IN ('solved','closed') ORDER BY snoozed_until LIMIT 50",
    at,
  );
  for (const ticket of due) {
    // Claim the wake-up first. updateTicket clears snoozed_until only when the
    // status really changes, so a ticket that is already open (a customer
    // reply raced the snooze) would otherwise be "woken" again on every run.
    const claim = await ws.run('UPDATE tickets SET snoozed_until = NULL WHERE workspace_id = ?1 AND id = ?2 AND snoozed_until IS NOT NULL', ticket.id);
    if (!claim.meta.changes) continue;
    const woke = await updateTicket(deps, ws, w, { ...ticket, snoozed_until: null }, { status: 'open' }, SYSTEM);
    await addMessage(deps, ws, w, woke, { body: 'Snooze ended; the ticket is back in the queue.', public: false, authorType: 'system', actor: SYSTEM });
  }
  // Solved/closed tickets keep no stale snooze.
  await ws.run("UPDATE tickets SET snoozed_until = NULL WHERE workspace_id = ?1 AND snoozed_until <= ?2 AND status IN ('solved','closed')", at);
  return due.length;
}
