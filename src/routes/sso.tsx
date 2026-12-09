import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { signToken, verifyToken } from '@aswincloud/auth';
import { auditStmt, type Actor } from '../lib/audit';
import { agentActor, type AppContext, type HonoEnv, type WorkspaceRow } from '../lib/context';
import { verifyPassword } from '../lib/crypto';
import { newId, now, scoped, type Scoped } from '../lib/db';
import { str } from '../lib/http';
import { sendMail } from '../lib/mailer';
import { startChallenge } from '../lib/mfa';
import { clientIp, rateLimit } from '../lib/ratelimit';
import { cookieOpts, createSession, destroySession, requireAgent } from '../lib/session';
import {
  FLOW_COOKIE,
  FLOW_TTL,
  hasUsablePassword,
  sessionIsFresh,
  identityFromCallback,
  isSsoProvider,
  newNonce,
  PROVIDER_LABEL,
  readFlow,
  signFlow,
  portalSsoErrorMessage,
  ssoErrorMessage,
  ssoMode,
  ssoProviders,
  ssoSecret,
  startUrl,
  unusablePasswordHash,
  type Identity,
  type Intent,
  type SsoMode,
  type SsoProvider,
} from '../lib/sso';
import { isBlocked } from '../lib/blocklist';
import { forVisitor } from '../lib/i18n';
import { createPortalToken } from '../lib/portal';
import { normEmail } from '../lib/text';
import { fromAddress, upsertContact } from '../lib/tickets';
import { workspaceBySlug } from '../lib/workspace';
import { PortalRequestPage } from '../views/public';
import { Layout } from '../views/layout';
import { SsoContinue, WorkspacePicker } from '../views/sso';
import { findInvite, InvitePage, LoginPage } from './auth';

// Sign-in, invite acceptance and account linking with Google / Microsoft.
//
// Policy (see docs/decisions.md): SSO never creates an agent by itself. An
// identity signs in as the agent it is linked to; an unlinked identity is
// matched to existing agents only by an email the provider verified, and is
// linked on that first sign-in. New agents still need an invite. Two-factor,
// removal from the team and session rotation work exactly as for passwords.

export const sso = new Hono<HonoEnv>();

const PICK_COOKIE = 'fd_sso_pick';
const PICK_PURPOSE = 'fd_sso_pick';
const PICK_TTL = 5 * 60;
const RATE_WINDOW = 15 * 60 * 1000;
/** Agents without a password may link only from a session this young (see decisions.md). */
const SSO_ACTOR: Actor = { type: 'system', name: 'single sign-on' };

// Callback and picker pages show who signed in; the URL may hold a relay.
sso.use('/auth/sso/*', async (c, next) => {
  await next();
  c.res.headers.set('Cache-Control', 'no-store');
});

function loginError(c: AppContext, error: string, status: 400 | 403 | 404 | 429 = 400) {
  return c.html(<LoginPage csrf={c.get('csrf')} error={error} providers={ssoProviders(c.env)} />, status);
}

/** Install-level denials (no workspace known yet) go to the Worker log; never tokens, only the email's domain. */
function logDenied(reason: string, provider: SsoProvider, email?: string) {
  console.warn('sso denied', JSON.stringify({ reason, provider, domain: email ? email.split('@').pop() : undefined }));
}

async function beginSso(c: AppContext, mode: SsoMode, provider: SsoProvider, intent: Intent, viaForm = false, fail?: (error: string) => Response | Promise<Response>) {
  const secret = await ssoSecret(c.env, mode);
  const nonce = newNonce();
  const start = await startUrl(mode, secret, provider, nonce);
  if (!start) return fail ? fail(portalSsoErrorMessage('provider_not_configured', provider)) : loginError(c, ssoErrorMessage('provider_not_configured', provider), 404);
  // Short-lived, signed, HttpOnly: binds the callback to this browser and says what it is for.
  setCookie(c, FLOW_COOKIE, await signFlow(secret, { n: nonce, p: provider, i: intent }), cookieOpts(FLOW_TTL));
  if (start.setCookie) c.header('Set-Cookie', start.setCookie, { append: true });
  if (!viaForm) return c.redirect(start.location, 302);
  // A form POST can't redirect off-site: our CSP has form-action 'self', and
  // browsers apply it to the redirects that follow a submission, so a 302 to
  // the broker/provider was silently blocked and the button just stayed
  // disabled. A same-site page that forwards with a Refresh header is a new
  // navigation, which form-action doesn't cover; the link is the fallback.
  c.header('Refresh', `0; url=${start.location}`);
  c.header('Cache-Control', 'no-store');
  return c.html(
    <Layout title={`Continuing to ${PROVIDER_LABEL[provider]}`} csrf={c.get('csrf')}>
      <SsoContinue provider={provider} location={start.location} />
    </Layout>,
  );
}

function activeProvider(c: AppContext, p: string | undefined): { mode: SsoMode; provider: SsoProvider } | null {
  const mode = ssoMode(c.env);
  if (!mode || !isSsoProvider(p) || !ssoProviders(c.env).includes(p)) return null;
  return { mode, provider: p };
}

// --- Start -----------------------------------------------------------------

sso.get('/auth/sso/:provider', async (c) => {
  const a = activeProvider(c, c.req.param('provider'));
  if (!a) return c.notFound();
  if (c.get('auth')) return c.redirect('/tickets', 303);
  if (!(await rateLimit(c.env.DB, '', `sso-ip:${clientIp(c.req.raw)}`, 30, RATE_WINDOW))) {
    return loginError(c, 'Too many attempts. Try again in 15 minutes.', 429);
  }
  return beginSso(c, a.mode, a.provider, { k: 'login' });
});

// The customer portal's "Continue with …": a plain link (GET), so the redirect
// off-site is an ordinary navigation. Ends in a portal link, never a session.
sso.get('/w/:slug/portal/sso/:provider', async (c) => {
  const w = await workspaceBySlug(c.env.DB, c.req.param('slug'));
  if (!w) return c.text('Not found', 404);
  const a = activeProvider(c, c.req.param('provider'));
  if (!a) return c.notFound();
  const vw = forVisitor(w, c.req.header('Accept-Language'));
  const fail = (error: string, status: 400 | 404 | 429 = 404) => portalError(c, vw, error, status);
  if (!(await rateLimit(c.env.DB, '', `sso-ip:${clientIp(c.req.raw)}`, 30, RATE_WINDOW))) return fail('Too many attempts. Try again in 15 minutes.', 429);
  return beginSso(c, a.mode, a.provider, { k: 'portal', w: w.id }, false, fail);
});

sso.post('/invite/:token/sso/:provider', async (c) => {
  const a = activeProvider(c, c.req.param('provider'));
  if (!a) return c.notFound();
  const token = c.req.param('token');
  if (!(await findInvite(c.env.DB, token))) return c.text('This invite link is invalid or has expired.', 404);
  if (!(await rateLimit(c.env.DB, '', `sso-ip:${clientIp(c.req.raw)}`, 30, RATE_WINDOW))) return c.text('Too many attempts. Try again in 15 minutes.', 429);
  return beginSso(c, a.mode, a.provider, { k: 'invite', t: token }, true);
});

sso.post('/account/sso/link', requireAgent, async (c) => {
  const auth = c.get('auth');
  const b = await c.req.parseBody();
  const a = activeProvider(c, str(b['provider']));
  if (!a) return c.redirect('/account?sso=unavailable#sso', 303);
  const ws = c.get('ws');
  const me = await ws.first<{ password_hash: string }>('SELECT password_hash FROM users WHERE workspace_id = ?1 AND id = ?2', auth.user.id);
  if (!me) return c.redirect('/login', 303);
  // One account per provider (the page shows no Link button for it either).
  if (await ws.first('SELECT id FROM user_identities WHERE workspace_id = ?1 AND user_id = ?2 AND provider = ?3', auth.user.id, a.provider)) {
    return c.redirect('/account?sso=provider_linked#sso', 303);
  }
  // A linked identity is a lasting way in, so a session cookie alone isn't
  // enough: the agent must have signed in recently (any method), or give
  // their current password. An older stolen cookie can't add a way in.
  if (!(await sessionIsFresh(c.env.DB, auth.workspace.id, auth.sessionId))) {
    if (!hasUsablePassword(me.password_hash)) return c.redirect('/account?sso=stale_session#sso', 303);
    const password = typeof b['password'] === 'string' ? b['password'] : '';
    if (!password) return c.redirect('/account?sso=reauth#sso', 303);
    if (!(await rateLimit(c.env.DB, auth.workspace.id, `pwchange:${auth.user.id}`, 10, RATE_WINDOW))) return c.redirect('/account?sso=too_many#sso', 303);
    if (!(await verifyPassword(password, me.password_hash))) return c.redirect('/account?sso=wrong_password#sso', 303);
  }
  return beginSso(c, a.mode, a.provider, { k: 'link', w: auth.workspace.id, u: auth.user.id, s: auth.sessionId }, true);
});

// --- Callback --------------------------------------------------------------

sso.get('/auth/sso/:provider/callback', async (c) => {
  const p = c.req.param('provider');
  const mode = ssoMode(c.env);
  if (!mode || !isSsoProvider(p)) return c.notFound();
  const provider = p;
  if (!(await rateLimit(c.env.DB, '', `sso-cb-ip:${clientIp(c.req.raw)}`, 30, RATE_WINDOW))) {
    return loginError(c, 'Too many attempts. Try again in 15 minutes.', 429);
  }
  const secret = await ssoSecret(c.env, mode);
  const flow = await readFlow(secret, getCookie(c, FLOW_COOKIE));
  // One round trip per cookie, whatever the outcome.
  deleteCookie(c, FLOW_COOKIE, { path: '/', secure: true });
  if (!flow || flow.p !== provider) {
    const relayError = c.req.query('relay_error');
    logDenied('bad_state', provider);
    return loginError(c, ssoErrorMessage(relayError ?? 'bad_state', provider));
  }
  const clear: string[] = [];
  const r = await identityFromCallback(c.env, mode, secret, provider, flow, c.req.raw, clear);
  for (const v of clear) c.header('Set-Cookie', v, { append: true });

  if (flow.i.k === 'link') return finishLink(c, provider, flow.i, r.ok ? r.id : null, r.ok ? '' : r.code);
  if (flow.i.k === 'portal') return finishPortal(c, provider, flow.i.w, r.ok ? r.id : null, r.ok ? '' : r.code);
  if (!r.ok) {
    logDenied(r.code, provider);
    if (flow.i.k === 'invite') return inviteError(c, flow.i.t, ssoErrorMessage(r.code, provider));
    return loginError(c, ssoErrorMessage(r.code, provider));
  }
  if (flow.i.k === 'invite') return finishInvite(c, flow.i.t, r.id);
  return finishLogin(c, secret, r.id);
});

// --- Sign-in ---------------------------------------------------------------

/** A (workspace, agent) the identity may sign in as; `i` is the identity row when already linked. */
interface Candidate {
  w: string;
  u: string;
  i?: string;
}

async function candidatesFor(db: D1Database, id: Identity): Promise<Candidate[] | 'unverified'> {
  // Unscoped by necessity, like password login: the identity is what tells us
  // the workspace. Only current members count.
  const linked = await db
    .prepare(
      `SELECT ui.id, ui.workspace_id, ui.user_id FROM user_identities ui
       JOIN memberships m ON m.workspace_id = ui.workspace_id AND m.user_id = ui.user_id
       WHERE ui.provider = ?1 AND ui.provider_user_id = ?2 ORDER BY ui.created_at LIMIT 20`,
    )
    .bind(id.provider, id.providerUserId)
    .all<{ id: string; workspace_id: string; user_id: string }>();
  if (linked.results.length) return linked.results.map((r) => ({ w: r.workspace_id, u: r.user_id, i: r.id }));
  // Matching by email is only as good as the provider's word that the address
  // is theirs: an unverified one (e.g. a Microsoft tenant's free-text mail
  // field) could name anyone.
  if (!id.emailVerified) return 'unverified';
  const byEmail = await db
    .prepare(
      `SELECT u.id, u.workspace_id FROM users u
       JOIN memberships m ON m.workspace_id = u.workspace_id AND m.user_id = u.id
       WHERE u.email = ?1 ORDER BY u.created_at LIMIT 20`,
    )
    .bind(id.email)
    .all<{ id: string; workspace_id: string }>();
  return byEmail.results.map((r) => ({ w: r.workspace_id, u: r.id }));
}

async function finishLogin(c: AppContext, secret: string, id: Identity) {
  const found = await candidatesFor(c.env.DB, id);
  if (found === 'unverified') {
    logDenied('email_not_verified', id.provider, id.email);
    return loginError(c, ssoErrorMessage('email_not_verified', id.provider), 403);
  }
  if (!found.length) {
    // Never create an agent here: access to a helpdesk is given by an admin's invite.
    logDenied('no_account', id.provider, id.email);
    return loginError(c, `No flaredesk account uses ${id.email}. Ask an admin of your workspace for an invite.`, 403);
  }
  if (found.length === 1) return completeLogin(c, found[0]!, id);
  // Several workspaces: let the person choose, but only among these.
  const token = await signToken(secret, JSON.stringify({ id, c: found }), PICK_PURPOSE, PICK_TTL);
  setCookie(c, PICK_COOKIE, token, cookieOpts(PICK_TTL));
  const choices = await Promise.all(
    found.map(async (f) => ({ id: f.w, name: (await scoped(c.env.DB, f.w).first<{ name: string }>('SELECT name FROM workspaces WHERE workspace_id = ?1'))?.name ?? f.w })),
  );
  return c.html(
    <Layout title="Choose a workspace" csrf={c.get('csrf')}>
      <WorkspacePicker csrf={c.get('csrf')} provider={id.provider} email={id.email} choices={choices} />
    </Layout>,
  );
}

sso.post('/auth/sso/pick', async (c) => {
  const mode = ssoMode(c.env);
  if (!mode) return c.notFound();
  const secret = await ssoSecret(c.env, mode);
  const raw = getCookie(c, PICK_COOKIE);
  deleteCookie(c, PICK_COOKIE, { path: '/', secure: true });
  const subject = raw && raw.length < 8000 ? await verifyToken(secret, raw, PICK_PURPOSE) : null;
  let pick: { id: Identity; c: Candidate[] } | null = null;
  try {
    pick = subject ? (JSON.parse(subject) as { id: Identity; c: Candidate[] }) : null;
  } catch {
    pick = null;
  }
  if (!pick || !isSsoProvider(pick.id?.provider) || !Array.isArray(pick.c)) return loginError(c, 'That choice expired. Sign in again.');
  const want = str((await c.req.parseBody())['workspace']);
  // Only a workspace from the signed list: the form value alone proves nothing.
  const chosen = pick.c.find((x) => x.w === want);
  if (!chosen) {
    logDenied('pick_outside_list', pick.id.provider, pick.id.email);
    return loginError(c, 'That workspace is not one you can sign in to. Sign in again.', 403);
  }
  return completeLogin(c, chosen, pick.id);
});

async function completeLogin(c: AppContext, cand: Candidate, id: Identity) {
  const ws = scoped(c.env.DB, cand.w);
  const label = `${PROVIDER_LABEL[id.provider]} ${id.email}`;
  // Re-checked here (the picker may be minutes old): removed agents have no membership.
  const u = await ws.first<{ id: string; name: string; email: string; totp_secret: string | null }>(
    `SELECT u.id, u.name, u.email, u.totp_secret FROM users u
     JOIN memberships m ON m.workspace_id = u.workspace_id AND m.user_id = u.id
     WHERE u.workspace_id = ?1 AND u.id = ?2`,
    cand.u,
  );
  if (!u) {
    await auditStmt(ws, null, SSO_ACTOR, 'sso.login_denied', `${label}: not a member`).run();
    return loginError(c, `No flaredesk account uses ${id.email}. Ask an admin of your workspace for an invite.`, 403);
  }
  const actor: Actor = { type: 'agent', id: u.id, name: u.name };
  const t = now();
  if (cand.i) {
    const r = await ws.run('UPDATE user_identities SET last_used_at = ?2, email = ?3 WHERE workspace_id = ?1 AND id = ?4 AND user_id = ?5', t, id.email, cand.i, u.id);
    if (!r.meta.changes) return loginError(c, 'That sign-in link is invalid or was already used. Try again.', 403);
  } else {
    // First SSO sign-in matched by verified email: link it, so later sign-ins
    // go by the provider's stable id even if the address changes.
    if (!id.emailVerified || u.email.toLowerCase() !== id.email) return loginError(c, ssoErrorMessage('email_not_verified', id.provider), 403);
    await ws.run(
      `INSERT INTO user_identities (workspace_id, id, user_id, provider, provider_user_id, email, created_at, last_used_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) ON CONFLICT (workspace_id, provider, provider_user_id) DO NOTHING`,
      newId(),
      u.id,
      id.provider,
      id.providerUserId,
      id.email,
      t,
    );
    const row = await ws.first<{ user_id: string }>('SELECT user_id FROM user_identities WHERE workspace_id = ?1 AND provider = ?2 AND provider_user_id = ?3', id.provider, id.providerUserId);
    if (row?.user_id !== u.id) {
      await auditStmt(ws, null, actor, 'sso.login_denied', `${label}: linked to another agent`).run();
      return loginError(c, 'That account is linked to another teammate.', 403);
    }
    await auditStmt(ws, null, actor, 'sso.link', `${label} (verified email, first sign-in)`).run();
  }
  if (u.totp_secret) {
    // The provider stands in for the password, not for the second factor.
    await auditStmt(ws, null, actor, 'sso.login', `${label}, two-factor pending`).run();
    await startChallenge(c, cand.w, u.id);
    return c.redirect('/login/2fa', 303);
  }
  await auditStmt(ws, null, actor, 'sso.login', label).run();
  await destroySession(c);
  await createSession(c, cand.w, u.id);
  return c.redirect('/tickets', 303);
}

// --- Invites ---------------------------------------------------------------

async function inviteError(c: AppContext, token: string, error: string, status: 400 | 403 | 409 = 400) {
  const invite = await findInvite(c.env.DB, token);
  if (!invite) return c.text('This invite link is invalid or has expired.', 404);
  return c.html(<InvitePage csrf={c.get('csrf')} invite={invite} token={token} error={error} providers={ssoProviders(c.env)} />, status);
}

async function finishInvite(c: AppContext, token: string, id: Identity) {
  const invite = await findInvite(c.env.DB, token);
  if (!invite) return c.text('This invite link is invalid or has expired.', 404);
  const ws = scoped(c.env.DB, invite.workspace_id);
  const label = `${PROVIDER_LABEL[id.provider]} ${id.email}`;
  const want = invite.email.toLowerCase();
  if (!id.emailVerified) {
    await auditStmt(ws, null, SSO_ACTOR, 'sso.invite_denied', `${label}: email not verified (invite for ${want})`).run();
    return inviteError(c, token, ssoErrorMessage('email_not_verified', id.provider), 403);
  }
  if (id.email !== want) {
    await auditStmt(ws, null, SSO_ACTOR, 'sso.invite_denied', `${label}: invite is for ${want}`).run();
    return inviteError(c, token, `You signed in to ${PROVIDER_LABEL[id.provider]} as ${id.email}, but this invite is for ${want}. Use that account, or choose a password below.`, 403);
  }
  if (await ws.first('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2', invite.email)) {
    return c.text('An account with this email already exists in the workspace.', 409);
  }
  if (await ws.first('SELECT id FROM user_identities WHERE workspace_id = ?1 AND provider = ?2 AND provider_user_id = ?3', id.provider, id.providerUserId)) {
    await auditStmt(ws, null, SSO_ACTOR, 'sso.invite_denied', `${label}: already linked to another agent`).run();
    return inviteError(c, token, 'That account is already linked to another teammate in this workspace.', 409);
  }
  const t = now();
  // Claim the invite first, so two tabs can't both turn it into an account.
  const claim = await ws.run('UPDATE invites SET accepted_at = ?2 WHERE workspace_id = ?1 AND id = ?3 AND accepted_at IS NULL', t, invite.id);
  if (!claim.meta.changes) return c.text('This invite link is invalid or has expired.', 404);
  const userId = newId();
  // Invites carry no name; the email's local part is a starting point the agent can edit.
  const name = (want.split('@')[0] ?? want).slice(0, 100) || want;
  const actor: Actor = { type: 'agent', id: userId, name };
  await ws.batch([
    // No usable password: they set one with "Forgot your password?" if they want one.
    ws.prepare('INSERT INTO users (workspace_id, id, email, name, password_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)', userId, invite.email, name, unusablePasswordHash(), t),
    ws.prepare('INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?1, ?2, ?3, ?4)', userId, invite.role, t),
    ws.prepare(
      'INSERT INTO user_identities (workspace_id, id, user_id, provider, provider_user_id, email, created_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)',
      newId(),
      userId,
      id.provider,
      id.providerUserId,
      id.email,
      t,
    ),
    auditStmt(ws, null, actor, 'sso.invite', `${label} joined as ${invite.role}`),
    auditStmt(ws, null, actor, 'sso.link', label),
  ]);
  await destroySession(c);
  await createSession(c, invite.workspace_id, userId);
  return c.redirect('/tickets', 303);
}

// --- Customer portal ---------------------------------------------------------

function portalError(c: AppContext, w: WorkspaceRow, error: string, status: 400 | 403 | 404 | 429 = 400) {
  return c.html(<PortalRequestPage w={w} csrf={c.get('csrf')} error={error} providers={ssoProviders(c.env)} />, status);
}

/**
 * A customer signed in with Google / Microsoft on a workspace's portal page.
 * The provider's verified email proves what clicking the emailed magic link
 * proves (they own the address), so they get exactly what that link gives: a
 * contact-scoped portal token for that address in THAT workspace (the one in
 * the signed intent). No session, user, membership or linked identity is
 * written, so an agent's address used here only ever gets the customer view.
 */
async function finishPortal(c: AppContext, provider: SsoProvider, workspaceId: string, id: Identity | null, code: string) {
  const ws = scoped(c.env.DB, workspaceId);
  const row = await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1');
  if (!row) {
    logDenied('portal_unknown_workspace', provider, id?.email);
    return c.text('Not found', 404);
  }
  const w = forVisitor(row, c.req.header('Accept-Language'));
  const name = PROVIDER_LABEL[provider];
  if (!id) {
    await auditStmt(ws, null, SSO_ACTOR, 'portal.sso_denied', `${name}: ${code.replace(/[^a-z0-9_:.-]/gi, '').slice(0, 60)}`).run();
    return portalError(c, w, portalSsoErrorMessage(code, provider));
  }
  const domain = id.email.split('@').pop() ?? '';
  // No linked identities for customers: the email is the only key, so it must be one the provider vouches for.
  if (!id.emailVerified) {
    await auditStmt(ws, null, SSO_ACTOR, 'portal.sso_denied', `${name}: email not verified (@${domain})`).run();
    return portalError(c, w, portalSsoErrorMessage('email_not_verified', provider), 403);
  }
  const email = normEmail(id.email);
  if (await isBlocked(ws, email)) {
    await auditStmt(ws, null, SSO_ACTOR, 'portal.sso_denied', `${name}: blocked sender (@${domain})`).run();
    return portalError(c, w, 'Requests from this address are not being accepted.', 403);
  }
  // Same lookup as the emailed-link form; a new requester becomes a contact
  // the way the web form makes one (organization by domain included).
  const existing = await ws.first<{ id: string }>('SELECT id FROM contacts WHERE workspace_id = ?1 AND email = ?2', email);
  const contactId = existing?.id ?? (await upsertContact(ws, { email })).id;
  const token = await createPortalToken(ws, contactId);
  await auditStmt(ws, null, { type: 'contact', id: contactId, name: 'Requester' }, 'portal.sso_login', `${name} (@${domain})${existing ? '' : ', new contact'}`).run();
  return c.redirect(`/p/${token}`, 303);
}

// --- Linking from the account page -----------------------------------------

async function finishLink(c: AppContext, provider: SsoProvider, intent: Extract<Intent, { k: 'link' }>, id: Identity | null, code: string) {
  const auth = c.get('auth');
  // Only the session that asked may finish: not another tab's later login,
  // not a different agent who signed in meanwhile.
  if (!auth || auth.sessionId !== intent.s || auth.user.id !== intent.u || auth.workspace.id !== intent.w) {
    if (auth) return c.redirect('/account?sso=link_session#sso', 303);
    return loginError(c, 'Sign in first, then link the account from your account page.', 403);
  }
  const ws = c.get('ws');
  const actor = agentActor(auth);
  if (!id) {
    await auditStmt(ws, null, actor, 'sso.link_failed', `${PROVIDER_LABEL[provider]}: ${code.replace(/[^a-z0-9_:.-]/gi, '').slice(0, 60)}`).run();
    const cancelled = code === 'provider_error:access_denied' || code === 'missing_code';
    return c.redirect(`/account?sso=${cancelled ? 'link_cancelled' : 'link_failed'}#sso`, 303);
  }
  const label = `${PROVIDER_LABEL[id.provider]} ${id.email}`;
  const existing = await ws.first<{ id: string; user_id: string }>(
    'SELECT id, user_id FROM user_identities WHERE workspace_id = ?1 AND provider = ?2 AND provider_user_id = ?3',
    id.provider,
    id.providerUserId,
  );
  if (existing && existing.user_id !== auth.user.id) {
    await auditStmt(ws, null, actor, 'sso.link_denied', `${label}: linked to another agent`).run();
    return c.redirect('/account?sso=link_conflict#sso', 303);
  }
  if (existing) return c.redirect('/account?sso=already_linked#sso', 303);
  // Linked to the agent of THIS session only. The identity's email may differ
  // from the account's: it is keyed by the provider's id, and the agent has
  // just proved who they are with their password (or a fresh sign-in).
  await ws.batch([
    ws.prepare(
      'INSERT INTO user_identities (workspace_id, id, user_id, provider, provider_user_id, email, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
      newId(),
      auth.user.id,
      id.provider,
      id.providerUserId,
      id.email,
      now(),
    ),
    auditStmt(ws, null, actor, 'sso.link', label),
  ]);
  await notifyLinked(c, ws, auth.workspace, auth.user.email, label);
  return c.redirect('/account?sso=linked#sso', 303);
}

/** A new way into the account deserves a heads-up, in case it wasn't them. */
async function notifyLinked(c: AppContext, ws: Scoped, w: WorkspaceRow, to: string, label: string) {
  try {
    await sendMail(c.env, ws, {
      to,
      from: fromAddress(c.env, w),
      subject: `New sign-in method on ${w.name}`,
      text:
        `${label} can now sign in to your ${w.name} account.\n\n` +
        `If this wasn't you, unlink it on your account page and change your password.\n`,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
  } catch (e) {
    console.error('sso link notice failed', e instanceof Error ? e.message : String(e));
  }
}

sso.post('/account/sso/:id/unlink', requireAgent, async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const row = await ws.first<{ id: string; provider: SsoProvider; email: string }>(
    'SELECT id, provider, email FROM user_identities WHERE workspace_id = ?1 AND id = ?2 AND user_id = ?3',
    c.req.param('id'),
    auth.user.id,
  );
  if (!row) return c.text('Not found', 404);
  const [me, count] = await Promise.all([
    ws.first<{ password_hash: string }>('SELECT password_hash FROM users WHERE workspace_id = ?1 AND id = ?2', auth.user.id),
    ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM user_identities WHERE workspace_id = ?1 AND user_id = ?2', auth.user.id),
  ]);
  // Refuse rather than warn: an agent with no password and no identity could
  // only get back in through a reset email, and might not know that.
  if (!hasUsablePassword(me?.password_hash) && (count?.n ?? 0) <= 1) return c.redirect('/account?sso=unlink_last#sso', 303);
  await ws.batch([
    ws.prepare('DELETE FROM user_identities WHERE workspace_id = ?1 AND id = ?2 AND user_id = ?3', row.id, auth.user.id),
    auditStmt(ws, null, agentActor(auth), 'sso.unlink', `${PROVIDER_LABEL[row.provider] ?? row.provider} ${row.email}`),
  ]);
  return c.redirect('/account?sso=unlinked#sso', 303);
});
