import { hashPassword } from './crypto';
import { newId, now, scoped } from './db';
import type { WorkspaceRow } from './context';

export const DEFAULT_SLA: Record<string, [number, number]> = {
  // priority: [first response minutes, resolution minutes]
  urgent: [60, 4 * 60],
  high: [4 * 60, 24 * 60],
  normal: [8 * 60, 3 * 24 * 60],
  low: [24 * 60, 7 * 24 * 60],
};

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export function validSlug(s: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(s);
}

export async function countWorkspaces(db: D1Database): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM workspaces').first<{ n: number }>();
  return r?.n ?? 0;
}

export async function workspaceBySlug(db: D1Database, slug: string): Promise<WorkspaceRow | null> {
  return db.prepare('SELECT * FROM workspaces WHERE slug = ?1').bind(slug).first<WorkspaceRow>();
}

export interface NewWorkspace {
  name: string;
  slug: string;
  ownerName: string;
  ownerEmail: string;
  ownerPassword: string;
  emailFrom?: string;
}

export async function createWorkspace(db: D1Database, input: NewWorkspace): Promise<{ workspaceId: string; userId: string }> {
  const workspaceId = newId();
  const userId = newId();
  const ws = scoped(db, workspaceId);
  const t = now();
  const hash = await hashPassword(input.ownerPassword);
  const stmts = [
    ws.prepare(
      'INSERT INTO workspaces (workspace_id, id, name, slug, email_from, created_at) VALUES (?1, ?1, ?2, ?3, ?4, ?5)',
      input.name,
      input.slug,
      input.emailFrom ?? null,
      t,
    ),
    ws.prepare(
      'INSERT INTO users (workspace_id, id, email, name, password_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      userId,
      input.ownerEmail.toLowerCase(),
      input.ownerName,
      hash,
      t,
    ),
    ws.prepare('INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?1, ?2, ?3, ?4)', userId, 'owner', t),
    ...Object.entries(DEFAULT_SLA).map(([p, [fr, res]]) =>
      ws.prepare(
        'INSERT INTO sla_policies (workspace_id, priority, first_response_minutes, resolution_minutes) VALUES (?1, ?2, ?3, ?4)',
        p,
        fr,
        res,
      ),
    ),
  ];
  await ws.batch(stmts);
  return { workspaceId, userId };
}
