import { newId, now, type Scoped } from './db';
import { EMAIL_RE, normEmail } from './text';

export interface BlockRow {
  id: string;
  pattern: string;
  created_at: number;
}

/** "a@b.c" blocks that address, "@b.c" (or "b.c") the whole domain. */
export function normalizePattern(raw: string): string | null {
  const v = normEmail(raw).replace(/^\*+/, '');
  if (EMAIL_RE.test(v)) return v;
  const domain = v.replace(/^@/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? `@${domain}` : null;
}

/** Shared mailbox providers: blocking the whole domain would drop real customers. */
export const FREEMAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com',
  'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'web.de', 'mail.com', 'yandex.com', 'zoho.com', 'fastmail.com',
]);

/** Why a pattern can't be blocked (our own team, or a shared mail provider), or null if it can. */
export async function blockRefusal(ws: Scoped, pattern: string): Promise<string | null> {
  if (pattern.startsWith('@') && FREEMAIL.has(pattern.slice(1))) return 'That is a shared mail provider; block the address instead.';
  // Suffix match for a domain, without LIKE: D1 refuses LIKE patterns over 50
  // bytes, and the long throwaway domains spam comes from exceed that.
  const own = pattern.startsWith('@')
    ? await ws.first('SELECT id FROM users WHERE workspace_id = ?1 AND substr(email, -length(?2)) = ?2', pattern)
    : await ws.first('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2', pattern);
  return own ? 'That would block a member of your team.' : null;
}

export async function isBlocked(ws: Scoped, email: string): Promise<boolean> {
  const addr = normEmail(email);
  const domain = addr.split('@')[1] ?? '';
  const r = await ws.first('SELECT id FROM blocked_senders WHERE workspace_id = ?1 AND (pattern = ?2 OR pattern = ?3) LIMIT 1', addr, `@${domain}`);
  return !!r;
}

export async function blockSender(ws: Scoped, pattern: string, userId: string | null): Promise<void> {
  await ws.run(
    'INSERT OR IGNORE INTO blocked_senders (workspace_id, id, pattern, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)',
    newId(),
    pattern,
    userId,
    now(),
  );
}

export async function listBlocked(ws: Scoped): Promise<BlockRow[]> {
  return ws.all<BlockRow>('SELECT id, pattern, created_at FROM blocked_senders WHERE workspace_id = ?1 ORDER BY pattern LIMIT 1000');
}
