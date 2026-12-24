import type { MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { CookieOptions } from 'hono/utils/cookie';
import { randomToken, sha256Hex, timingSafeEqual } from './crypto';
import { now, scoped } from './db';
import type { AppContext, HonoEnv, Role, UserRow, WorkspaceRow } from './context';

export const SESSION_COOKIE = 'fd_session';
export const CSRF_COOKIE = 'fd_csrf';
const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;

export function cookieOpts(maxAgeSeconds?: number): CookieOptions {
  return { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', ...(maxAgeSeconds ? { maxAge: maxAgeSeconds } : {}) };
}

export async function createSession(c: AppContext, workspaceId: string, userId: string): Promise<void> {
  const token = randomToken();
  const ws = scoped(c.env.DB, workspaceId);
  await ws.run(
    'INSERT INTO sessions (workspace_id, id, user_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)',
    await sha256Hex(token),
    userId,
    now() + SESSION_TTL_MS,
    now(),
  );
  setCookie(c, SESSION_COOKIE, token, cookieOpts(SESSION_TTL_MS / 1000));
  // Rotate the CSRF token on privilege change.
  const csrf = randomToken();
  setCookie(c, CSRF_COOKIE, csrf, cookieOpts());
  c.set('csrf', csrf);
}

export async function destroySession(c: AppContext): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const auth = c.get('auth');
    if (auth) await scoped(c.env.DB, auth.workspace.id).run('DELETE FROM sessions WHERE workspace_id = ?1 AND id = ?2', auth.sessionId);
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
}

// Loads the agent session if there is one; never rejects.
export const loadSession: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const id = await sha256Hex(token);
    // Unscoped by necessity: the session row is what tells us the workspace.
    const s = await c.env.DB.prepare('SELECT workspace_id, user_id, expires_at FROM sessions WHERE id = ?1')
      .bind(id)
      .first<{ workspace_id: string; user_id: string; expires_at: number }>();
    if (s && s.expires_at > now()) {
      const ws = scoped(c.env.DB, s.workspace_id);
      const user = await ws.first<UserRow & { role: Role }>(
        `SELECT u.id, u.email, u.name, u.away, m.role FROM users u
         JOIN memberships m ON m.user_id = u.id AND m.workspace_id = u.workspace_id
         WHERE u.workspace_id = ?1 AND u.id = ?2`,
        s.user_id,
      );
      const workspace = await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1');
      if (user && workspace) {
        const unread = await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = ?1 AND user_id = ?2 AND read_at IS NULL', user.id);
        c.set('auth', { user: { id: user.id, email: user.email, name: user.name, away: user.away ?? 0 }, role: user.role, workspace, sessionId: id, unread: unread?.n ?? 0 });
        c.set('ws', ws);
        c.set('workspace', workspace);
      }
    }
  }
  await next();
};

export const requireAgent: MiddlewareHandler<HonoEnv> = async (c, next) => {
  if (!c.get('auth')) {
    if (c.req.header('HX-Request')) {
      c.header('HX-Redirect', '/login');
      return c.body(null, 401);
    }
    return c.redirect('/login', 303);
  }
  await next();
};

// Collaborators get an allowlist inside the agent app rather than a list of
// forbidden routes, so a newly added route is closed to them by default.
// Public pages (help center, portal, web form…) are outside AGENT_AREA and
// behave as for any visitor.
const AGENT_AREA = /^\/(?:$|overview|tickets|settings|reports|contacts|kb|notifications|attachments|live|account)(?:\/|$)/;
const COLLABORATOR_GET = [
  /^\/$/,
  /^\/overview$/,
  /^\/tickets$/,
  /^\/tickets\/(?:board|quick|counts)$/,
  /^\/tickets\/\d+(?:\/thread)?$/,
  /^\/attachments\/[^/]+(?:\/preview)?$/,
  /^\/live$/,
  /^\/notifications(?:\/[^/]+)?$/,
  /^\/account$/,
];
const COLLABORATOR_POST = [
  // Internal notes only; the handler rejects public replies and side effects.
  /^\/tickets\/\d+\/messages$/,
  /^\/tickets\/\d+\/follow$/,
  /^\/tickets\/views(?:\/[^/]+\/delete)?$/,
  /^\/notifications\/read-all$/,
  /^\/account(?:\/.*)?$/,
];

export const collaboratorGuard: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.get('auth');
  if (auth?.role === 'collaborator') {
    // Must be the path the router matches: Hono percent-decodes it, so the raw
    // URL pathname would let /%74ickets/1/update slip past the allowlist.
    const path = c.req.path;
    if (AGENT_AREA.test(path)) {
      const list = c.req.method === 'GET' || c.req.method === 'HEAD' ? COLLABORATOR_GET : COLLABORATOR_POST;
      if (!list.some((re) => re.test(path))) return c.text('Collaborators can read tickets and add internal notes only.', 403);
    }
  }
  await next();
};

export const requireAdmin: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.get('auth');
  if (!auth) return c.redirect('/login', 303);
  if (auth.role !== 'owner' && auth.role !== 'admin') return c.text('Forbidden', 403);
  await next();
};

// Double-submit CSRF: a random HttpOnly cookie whose value is also embedded in
// every form (`_csrf`) and sent by htmx as X-CSRF-Token. Applies to all
// browser POSTs, including public ones (login, web form, portal). Bearer-token
// endpoints (/api, /integrations) are exempt because cookies grant nothing there.
export const csrf: MiddlewareHandler<HonoEnv> = async (c, next) => {
  let token = getCookie(c, CSRF_COOKIE);
  if (!token) {
    token = randomToken();
    setCookie(c, CSRF_COOKIE, token, cookieOpts());
  }
  c.set('csrf', token);

  const method = c.req.method;
  const path = new URL(c.req.url).pathname;
  const exempt = path.startsWith('/api/') || path.startsWith('/integrations/');
  if (!exempt && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const origin = c.req.header('Origin');
    if (origin && origin !== 'null' && origin !== new URL(c.req.url).origin) {
      return c.text('Cross-origin request blocked', 403);
    }
    let sent = c.req.header('X-CSRF-Token') ?? '';
    const ct = c.req.header('Content-Type') ?? '';
    if (ct.includes('form')) {
      // Parsed here even when the header carries the token: Hono caches the
      // result for the handler, and a body that isn't valid form data (e.g.
      // multipart without a boundary) is a client error, not a crash.
      let body: Awaited<ReturnType<typeof c.req.parseBody>>;
      try {
        body = await c.req.parseBody();
      } catch {
        return c.text('The form could not be read. Reload the page and try again.', 400);
      }
      if (!sent) sent = typeof body['_csrf'] === 'string' ? body['_csrf'] : '';
    }
    if (!getCookie(c, CSRF_COOKIE) || !sent || !timingSafeEqual(sent, token)) {
      return c.text('Invalid or missing CSRF token. Reload the page and try again.', 403);
    }
  }
  await next();
};
