import type { Scoped } from './db';

// Time tracking: agents log minutes against a ticket so teams can see effort
// per ticket and per agent (billing, staffing). Entries are append-only notes
// of work, not a running timer, which keeps it simple and multi-device safe.

export interface TimeEntry {
  id: string;
  user_id: string;
  user_name: string | null;
  minutes: number;
  note: string | null;
  created_at: number;
}

export const MAX_ENTRY_MINUTES = 24 * 60;

/** Accepts "45", "45m", "1h", "1h 30m", "1.5h" or "1:30"; returns minutes or null. */
export function parseDuration(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  let total: number;
  if ((m = s.match(/^(\d{1,2}):([0-5]\d)$/))) total = Number(m[1]) * 60 + Number(m[2]);
  else if ((m = s.match(/^(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?(?:\s*(\d+)\s*m(?:in(?:utes?)?)?)?$/))) total = Number(m[1]) * 60 + Number(m[2] ?? 0);
  else if ((m = s.match(/^(\d+)\s*(?:m|min|mins|minutes?)?$/))) total = Number(m[1]);
  else return null;
  total = Math.round(total);
  return total >= 1 && total <= MAX_ENTRY_MINUTES ? total : null;
}

export function fmtMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

export function listTime(ws: Scoped, ticketId: string): Promise<TimeEntry[]> {
  return ws.all<TimeEntry>(
    `SELECT e.id, e.user_id, u.name AS user_name, e.minutes, e.note, e.created_at FROM time_entries e
     LEFT JOIN users u ON u.workspace_id = e.workspace_id AND u.id = e.user_id
     WHERE e.workspace_id = ?1 AND e.ticket_id = ?2 ORDER BY e.created_at DESC LIMIT 100`,
    ticketId,
  );
}

export async function addTime(ws: Scoped, ticketId: string, userId: string, minutes: number, note: string | null, at = Date.now()): Promise<void> {
  await ws.run(
    'INSERT INTO time_entries (workspace_id, id, ticket_id, user_id, minutes, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    crypto.randomUUID(),
    ticketId,
    userId,
    minutes,
    note,
    at,
  );
}
