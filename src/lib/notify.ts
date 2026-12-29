import type { Member } from './context';
import { newId, now, type Scoped } from './db';

// In-app notifications. Email notifications stay as they are; this is the
// inbox behind the bell in the top bar.

export type NotificationKind = 'assigned' | 'reply' | 'mention' | 'sla' | 'csat';
export const EMAIL_KINDS: [NotificationKind, string][] = [
  ['assigned', 'A ticket is assigned to me'],
  ['reply', 'A requester replies on my ticket'],
  ['mention', 'Someone @mentions me'],
  ['sla', 'SLA warnings and breaches'],
  ['csat', 'A customer rates my ticket as bad'],
];

/** Email preferences are stored as the kinds an agent switched off. */
export function wantsEmail(emailOff: string | null | undefined, kind: NotificationKind): boolean {
  return !(emailOff ?? '').split(',').includes(kind);
}

export interface NotificationRow {
  id: string;
  ticket_id: string | null;
  ticket_number: number | null;
  ticket_subject: string | null;
  kind: NotificationKind;
  text: string;
  created_at: number;
  read_at: number | null;
}

export function notificationStmt(ws: Scoped, userId: string, ticketId: string | null, kind: NotificationKind, text: string): D1PreparedStatement {
  return ws.prepare(
    'INSERT INTO notifications (workspace_id, id, user_id, ticket_id, kind, text, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    newId(),
    userId,
    ticketId,
    kind,
    text.slice(0, 300),
    now(),
  );
}

export async function unreadCount(ws: Scoped, userId: string): Promise<number> {
  return (await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = ?1 AND user_id = ?2 AND read_at IS NULL', userId))?.n ?? 0;
}

export async function listNotifications(ws: Scoped, userId: string, limit = 50): Promise<NotificationRow[]> {
  return ws.all<NotificationRow>(
    `SELECT n.id, n.ticket_id, t.number AS ticket_number, t.subject AS ticket_subject, n.kind, n.text, n.created_at, n.read_at
     FROM notifications n LEFT JOIN tickets t ON t.workspace_id = n.workspace_id AND t.id = n.ticket_id
     WHERE n.workspace_id = ?1 AND n.user_id = ?2 ORDER BY n.created_at DESC LIMIT ?3`,
    userId,
    limit,
  );
}

/**
 * The handle the composer inserts when a teammate is picked from the "@"
 * list: the full name with dots for spaces, minus anything a handle can't
 * hold ("Seán O'Brien (Billing)" → "seán.obrien.billing").
 */
export function mentionHandle(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '.')
    .replace(/[^\p{L}\p{N}._-]/gu, '')
    .replace(/^[._-]+|[._-]+$/g, '');
}

/**
 * Agents mentioned in a note: `@first-name`, `@full.name`/`@full-name`, or the
 * local part of their email. Case-insensitive; ambiguous first names notify
 * everyone who has that first name, which errs on the side of telling people.
 */
export function mentionedMembers(text: string, members: Member[]): Member[] {
  const handles = new Set([...text.matchAll(/(?:^|[^\w@])@([\p{L}\p{N}][\p{L}\p{N}._-]{0,40})/gu)].map((m) => m[1]!.toLowerCase().replace(/[._-]+$/, '')));
  if (!handles.size) return [];
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  return members.filter((m) => {
    const first = m.name.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    const full = m.name.trim().toLowerCase();
    const options = [first, norm(m.name), full.replace(/\s+/g, '.'), full.replace(/\s+/g, '-'), mentionHandle(m.name), m.email.split('@')[0]!.toLowerCase()];
    return options.some((o) => o && handles.has(o));
  });
}
