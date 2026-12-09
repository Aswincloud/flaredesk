import { now, type Scoped } from './db';
import { EMAIL_RE, normEmail } from './text';

export const MAX_CCS = 10;

export async function listCcs(ws: Scoped, ticketId: string): Promise<string[]> {
  const rows = await ws.all<{ email: string }>('SELECT email FROM ticket_ccs WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at, email', ticketId);
  return rows.map((r) => r.email);
}

/**
 * Adds CCs, skipping invalid addresses, the requester, the workspace's own
 * addresses and team members (agents get notifications instead). Returns the
 * addresses actually added.
 */
export async function addCcs(ws: Scoped, ticketId: string, emails: string[], exclude: string[]): Promise<string[]> {
  const current = await listCcs(ws, ticketId);
  const skip = new Set([...exclude.map(normEmail), ...current]);
  const team = new Set((await ws.all<{ email: string }>('SELECT email FROM users WHERE workspace_id = ?1')).map((u) => u.email));
  const added: string[] = [];
  for (const raw of emails) {
    const e = normEmail(raw);
    if (!EMAIL_RE.test(e) || e.length > 254 || skip.has(e) || team.has(e)) continue;
    if (current.length + added.length >= MAX_CCS) break;
    skip.add(e);
    added.push(e);
  }
  if (added.length) {
    await ws.batch(added.map((e) => ws.prepare('INSERT OR IGNORE INTO ticket_ccs (workspace_id, ticket_id, email, created_at) VALUES (?1, ?2, ?3, ?4)', ticketId, e, now())));
  }
  return added;
}

export async function removeCc(ws: Scoped, ticketId: string, email: string): Promise<boolean> {
  const r = await ws.run('DELETE FROM ticket_ccs WHERE workspace_id = ?1 AND ticket_id = ?2 AND email = ?3', ticketId, normEmail(email));
  return (r.meta.changes ?? 0) > 0;
}
