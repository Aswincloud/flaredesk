import { randomToken, sha256Hex } from './crypto';
import { newId, now, type Scoped } from './db';

export const PORTAL_TTL_MS = 30 * 24 * 3600 * 1000;
/**
 * How long an expired token's row is kept before the cron deletes it. An
 * expired token opens nothing (findPortalToken refuses it); the row only
 * tells the "this link has expired" page which help desk to send the
 * customer back to for a new link.
 */
export const PORTAL_EXPIRED_KEEP_MS = 60 * 24 * 3600 * 1000;

export interface PortalToken {
  workspace_id: string;
  contact_id: string;
  ticket_id: string | null;
}

/**
 * Creates a magic link token. With `ticketId` the token only opens that one
 * ticket: used for links shown on screen after the public web form, where we
 * cannot know the submitter really owns the email address they typed.
 */
export async function createPortalToken(ws: Scoped, contactId: string, ticketId: string | null = null): Promise<string> {
  const token = randomToken();
  await ws.run(
    'INSERT INTO portal_tokens (workspace_id, id, contact_id, ticket_id, token_hash, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    newId(),
    contactId,
    ticketId,
    await sha256Hex(token),
    now() + PORTAL_TTL_MS,
    now(),
  );
  return token;
}

export async function findPortalToken(db: D1Database, token: string): Promise<PortalToken | null> {
  if (!token || token.length > 100) return null;
  // Unscoped by necessity: the token is what identifies the workspace.
  const row = await db
    .prepare('SELECT workspace_id, contact_id, ticket_id, expires_at FROM portal_tokens WHERE token_hash = ?1')
    .bind(await sha256Hex(token))
    .first<PortalToken & { expires_at: number }>();
  if (!row || row.expires_at < now()) return null;
  return { workspace_id: row.workspace_id, contact_id: row.contact_id, ticket_id: row.ticket_id };
}

/**
 * The workspace a portal token belongs or belonged to and whether it has
 * expired, or null for a token we never issued (or one already cleaned up).
 * Grants nothing: use it only to tell the holder of a dead link where to get
 * a new one.
 */
export async function portalTokenWorkspace(db: D1Database, token: string): Promise<{ workspaceId: string; expired: boolean } | null> {
  if (!token || token.length > 100) return null;
  // Unscoped by necessity, like findPortalToken.
  const row = await db
    .prepare('SELECT workspace_id, expires_at FROM portal_tokens WHERE token_hash = ?1')
    .bind(await sha256Hex(token))
    .first<{ workspace_id: string; expires_at: number }>();
  return row ? { workspaceId: row.workspace_id, expired: row.expires_at < now() } : null;
}

export function portalUrl(origin: string, token: string): string {
  return `${origin}/p/${token}`;
}
