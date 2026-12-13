import type { Context } from 'hono';
import type { Env } from '../env';
import type { Actor } from './audit';
import { Scoped } from './db';

export type Role = 'owner' | 'admin' | 'agent' | 'collaborator';

/** Collaborators read tickets and add internal notes; they never reply, change or own tickets. */
export function isCollaborator(role: Role): boolean {
  return role === 'collaborator';
}

/** Members who can be assigned tickets (and so appear in assignee pickers). */
export function assignable<T extends { role: Role }>(members: T[]): T[] {
  return members.filter((m) => m.role !== 'collaborator');
}

export interface WorkspaceRow {
  id: string;
  name: string;
  slug: string;
  ticket_seq: number;
  email_from: string | null;
  inbound_address: string | null;
  auto_ack: number;
  auto_close_days: number;
  ai_triage: number;
  csat_enabled: number;
  mcp_enabled: number;
  default_group_id: string | null;
  locale: string;
  business_hours: string | null;
  retention_days?: number;
  ack_template?: string | null;
  ack_closed_template?: string | null;
  assign_on_reply?: number;
  csat_delay_hours?: number;
  chat_webhook_url?: string | null;
  brand_color?: string | null;
  digest_sent_on?: string | null;
  brand_logo_key?: string | null;
  brand_version?: number;
  chat_events?: string | null;
  chatwoot_token_hash: string | null;
  chatwoot_base_url: string | null;
  /** Chatwoot API access token for copying portal replies back. A credential: never rendered, never logged. */
  chatwoot_api_token?: string | null;
  created_at: number;
}

export interface UserRow {
  id: string;
  email: string;
  name: string;
  /** 1 when the agent marked themselves away (skipped by round robin). */
  away?: number;
}

export interface AuthInfo {
  user: UserRow;
  role: Role;
  workspace: WorkspaceRow;
  sessionId: string;
  /** Unread in-app notifications, for the bell in the top bar. */
  unread?: number;
}

export type HonoEnv = {
  Bindings: Env;
  Variables: { auth: AuthInfo; csrf: string; ws: Scoped; workspace: WorkspaceRow };
};

export type AppContext = Context<HonoEnv>;

// What domain code needs from the request: bindings plus a way to finish
// background work (webhook deliveries, AI triage) after the response.
export interface Deps {
  env: Env;
  waitUntil: (p: Promise<unknown>) => void;
  origin: string;
}

/**
 * Base URL for links we put in mail. The request's own origin comes from the
 * Host header, which a self-hosted runtime behind a proxy takes from the
 * client: asking for a reset with `Host: evil.example` would mail the victim a
 * working token on the attacker's site. So the configured PUBLIC_URL wins.
 */
export function publicOrigin(env: Env, requestUrl: string): string {
  const configured = (env.PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/]+$/.test(configured) ? configured : new URL(requestUrl).origin;
}

export function depsFrom(c: { env: Env; executionCtx: { waitUntil(p: Promise<unknown>): void }; req: { url: string } }): Deps {
  return {
    env: c.env,
    waitUntil: (p) => {
      try {
        c.executionCtx.waitUntil(p);
      } catch {
        // No execution context (unit tests): let it run detached.
        p.catch(() => {});
      }
    },
    origin: publicOrigin(c.env, c.req.url),
  };
}

export function isAdmin(role: Role): boolean {
  return role === 'owner' || role === 'admin';
}

export function agentActor(a: AuthInfo): Actor {
  return { type: 'agent', id: a.user.id, name: a.user.name };
}

export interface Member {
  id: string;
  name: string;
  email: string;
  role: Role;
  away?: number;
}

export async function listMembers(ws: Scoped): Promise<Member[]> {
  return ws.all<Member>(
    `SELECT u.id, u.name, u.email, m.role, u.away FROM memberships m JOIN users u ON u.id = m.user_id AND u.workspace_id = m.workspace_id
     WHERE m.workspace_id = ?1 ORDER BY u.name`,
  );
}
