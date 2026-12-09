import { signRelay } from '@aswincloud/auth';
import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { app } from '../src/index';
import { totpAt } from '../src/lib/totp';
import { BASE, Browser, makeWorkspace, uniq, type TestWorkspace } from './helpers';

const BROKER = 'https://broker.test';
const RELAY_SECRET = 'relay-secret-for-the-tests-0123456789';
const brokerEnv = { ...env, AUTH_BROKER_URL: BROKER, RELAY_SECRET } as Env;
const directEnv = {
  ...env,
  GOOGLE_CLIENT_ID: 'google-client',
  GOOGLE_CLIENT_SECRET: 'google-secret',
  MICROSOFT_CLIENT_ID: 'ms-client',
  MICROSOFT_CLIENT_SECRET: 'ms-secret',
} as Env;

/** A browser talking to the app with a chosen env (SSO settings differ per test). */
class SsoBrowser extends Browser {
  constructor(readonly env: Env) {
    super();
  }

  override async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('Cookie', this.cookieHeader());
    if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', this.ip);
    const url = path.startsWith('http') ? path : BASE + path;
    const res = await app.fetch(new Request(url, { ...init, headers, redirect: 'manual' }), this.env, createExecutionContext());
    this.store(res);
    return res;
  }

  clone(): SsoBrowser {
    const b = new SsoBrowser(this.env);
    b.cookies = new Map(this.cookies);
    b.ip = this.ip;
    return b;
  }
}

async function loginAs(e: Env, email: string, password: string): Promise<SsoBrowser> {
  const b = new SsoBrowser(e);
  const res = await b.post('/login', { email, password });
  expect(res.status).toBe(303);
  return b;
}

/**
 * Follows the start to the (mock) broker and returns the nonce it was given.
 * Link-started flows (GET) redirect; form-started ones (POST) answer with a
 * same-site page that forwards via a Refresh header, because CSP form-action
 * 'self' makes browsers block a POST that redirects off-site.
 */
async function brokerStart(b: SsoBrowser, provider = 'google', path = `/auth/sso/${provider}`, form?: Record<string, string>): Promise<string> {
  const res = form ? await b.post(path, form) : await b.get(path);
  let target: string;
  if (form) {
    expect(res.status).toBe(200);
    expect(res.headers.get('Location')).toBeNull();
    expect(res.headers.get('Content-Security-Policy') ?? '').toContain("form-action 'self'");
    const refresh = res.headers.get('Refresh') ?? '';
    expect(refresh).toMatch(/^0; url=https:\/\//);
    target = refresh.slice('0; url='.length);
    // The visible fallback link points to the same place.
    const html = await res.text();
    expect(html).toContain(`data-sso-location="${target.replaceAll('&', '&amp;')}"`);
  } else {
    expect(res.status).toBe(302);
    target = res.headers.get('Location')!;
  }
  const loc = new URL(target);
  expect(`${loc.origin}${loc.pathname}`).toBe(`${BROKER}/api/oauth/${provider}/start`);
  return loc.searchParams.get('nonce')!;
}

interface Who {
  email: string;
  sub?: string;
  verified?: boolean;
  provider?: string;
}

async function relay(nonce: string, who: Who, ttl?: number): Promise<string> {
  const claims = {
    email: who.email,
    provider: who.provider ?? 'google',
    nonce,
    ...(who.sub ? { providerUserId: who.sub } : {}),
    ...(who.verified === false ? { emailVerified: false } : {}),
  };
  return ttl === undefined ? signRelay(RELAY_SECRET, claims) : signRelay(RELAY_SECRET, claims, ttl);
}

const callback = (b: SsoBrowser, r: string, provider = 'google') => b.get(`/auth/sso/${provider}/callback?relay=${encodeURIComponent(r)}`);

/** Whole broker round trip as the login flow. */
async function ssoLogin(b: SsoBrowser, who: Who): Promise<Response> {
  const nonce = await brokerStart(b, who.provider ?? 'google');
  return callback(b, await relay(nonce, who), who.provider ?? 'google');
}

async function identities(userId: string) {
  return (await env.DB.prepare('SELECT * FROM user_identities WHERE user_id = ?1').bind(userId).all<{ id: string; workspace_id: string; provider: string; provider_user_id: string; email: string; last_used_at: number | null }>()).results;
}

async function auditActions(workspaceId: string): Promise<string[]> {
  const r = await env.DB.prepare("SELECT action, detail FROM audit_log WHERE workspace_id = ?1 AND action LIKE 'sso.%' ORDER BY rowid").bind(workspaceId).all<{ action: string; detail: string }>();
  return r.results.map((x) => x.action);
}

async function inviteToken(owner: TestWorkspace, email: string, role = 'agent'): Promise<string> {
  const page = await (await owner.browser.post('/settings/team/invite', { email, role })).text();
  return /\/invite\/([A-Za-z0-9_-]+)/.exec(page)![1]!;
}

async function userId(workspaceId: string, email: string): Promise<string | undefined> {
  return (await env.DB.prepare('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2').bind(workspaceId, email).first<{ id: string }>())?.id;
}

const signedIn = (res: Response) => res.status === 303 && res.headers.get('Location') === '/tickets' && res.headers.getSetCookie().some((c) => c.startsWith('fd_session='));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SSO configuration', () => {
  // /login sends a fresh install to /setup.
  beforeAll(async () => {
    await makeWorkspace();
  });

  it('shows no buttons and no routes when nothing is configured', async () => {
    const b = new SsoBrowser(env as Env);
    const res = await b.get('/login');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<form method="post" action="/login"');
    expect(html).not.toContain('Continue with');
    expect(html).not.toContain('sso-divider');
    expect((await b.get('/auth/sso/google')).status).toBe(404);
    expect((await b.get('/auth/sso/google/callback?relay=x')).status).toBe(404);
  });

  it('needs PUBLIC_URL: the callback URL never comes from the Host header', async () => {
    const b = new SsoBrowser({ ...brokerEnv, PUBLIC_URL: '' } as Env);
    expect(await (await b.get('/login')).text()).not.toContain('Continue with');
    expect((await b.get('/auth/sso/google')).status).toBe(404);
  });

  it('shows both providers in broker mode, with inline logos', async () => {
    const html = await (await new SsoBrowser(brokerEnv).get('/login')).text();
    expect(html).toContain('href="/auth/sso/google"');
    expect(html).toContain('href="/auth/sso/microsoft"');
    expect(html).toContain('<svg class="sso-logo"');
    expect(html).not.toMatch(/<img[^>]+(google|microsoft)/i);
  });

  it('shows only the providers with credentials in direct mode', async () => {
    const onlyGoogle = { ...env, GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 's' } as Env;
    const b = new SsoBrowser(onlyGoogle);
    const html = await (await b.get('/login')).text();
    expect(html).toContain('Continue with Google');
    expect(html).not.toContain('Continue with Microsoft');
    expect((await b.get('/auth/sso/microsoft')).status).toBe(404);
  });

  it('rejects unknown providers', async () => {
    const b = new SsoBrowser(brokerEnv);
    expect((await b.get('/auth/sso/github')).status).toBe(404);
    expect((await b.get('/auth/sso/github/callback')).status).toBe(404);
  });
});

describe('broker mode: start', () => {
  it('redirects to the broker with the site, the PUBLIC_URL callback and a nonce in a signed cookie', async () => {
    const b = new SsoBrowser({ ...brokerEnv, AUTH_BROKER_SITE: 'desk-site' } as Env);
    // A forged Host and a `return` parameter must not change where the broker sends the user back.
    const res = await b.fetch('https://evil.example/auth/sso/google?return=https://evil.example/x&next=https://evil.example');
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('Location')!);
    expect(loc.origin).toBe(BROKER);
    expect(loc.pathname).toBe('/api/oauth/google/start');
    expect(loc.searchParams.get('site')).toBe('desk-site');
    expect(loc.searchParams.get('return')).toBe('https://desk.test/auth/sso/google/callback');
    expect(loc.searchParams.get('nonce')!.length).toBeGreaterThanOrEqual(16);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('fd_sso='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Max-Age=600/i);
    // The nonce itself is not readable from the cookie's subject without the key, but it is signed.
    expect(cookie).toMatch(/^fd_sso=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+;/);
  });

  it('defaults the site id to flaredesk', async () => {
    const res = await new SsoBrowser(brokerEnv).get('/auth/sso/microsoft');
    expect(new URL(res.headers.get('Location')!).searchParams.get('site')).toBe('flaredesk');
  });

  it('sends signed-in agents to the app instead', async () => {
    const w = await makeWorkspace();
    const b = await loginAs(brokerEnv, w.email, w.password);
    const res = await b.get('/auth/sso/google');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/tickets');
  });

  it('rate limits starts per IP', async () => {
    const b = new SsoBrowser(brokerEnv);
    let last = 0;
    for (let i = 0; i < 32; i++) last = (await b.get('/auth/sso/google')).status;
    expect(last).toBe(429);
  });
});

describe('broker mode: sign-in', () => {
  it('signs an existing agent in by verified email, links the identity and uses it afterwards', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    const sub = uniq('sub');
    const res = await ssoLogin(b, { email: w.email.toUpperCase(), sub });
    expect(signedIn(res)).toBe(true);
    expect(b.cookies.has('fd_sso')).toBe(false);
    expect((await b.get('/tickets')).status).toBe(200);
    const ids = await identities(w.userId);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatchObject({ workspace_id: w.workspaceId, provider: 'google', provider_user_id: sub, email: w.email });
    expect(await auditActions(w.workspaceId)).toEqual(['sso.link', 'sso.login']);

    // Later the provider reports another (even unverified) address: the stable id still signs in.
    const again = await ssoLogin(new SsoBrowser(brokerEnv), { email: 'renamed@other.example', sub, verified: false });
    expect(signedIn(again)).toBe(true);
    expect((await identities(w.userId))[0]!.email).toBe('renamed@other.example');
  });

  it('rotates the session on sign-in', async () => {
    const w = await makeWorkspace();
    const b = await loginAs(brokerEnv, w.email, w.password);
    const old = b.cookies.get('fd_session')!;
    await b.post('/logout');
    b.cookies.set('fd_session', old); // a stale cookie lying around
    const res = await ssoLogin(b, { email: w.email, sub: uniq('sub') });
    expect(signedIn(res)).toBe(true);
    expect(b.cookies.get('fd_session')).not.toBe(old);
  });

  it('never creates an agent for an unknown email', async () => {
    const email = `${uniq('nobody')}@example.com`;
    const b = new SsoBrowser(brokerEnv);
    const res = await ssoLogin(b, { email, sub: uniq('sub') });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('Ask an admin');
    expect(b.cookies.has('fd_session')).toBe(false);
    expect(await env.DB.prepare('SELECT id FROM users WHERE email = ?1').bind(email).first()).toBeNull();
    expect((await b.get('/tickets')).status).toBe(303);
  });

  it('does not match or link an unverified email', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    const res = await ssoLogin(b, { email: w.email, sub: uniq('sub'), verified: false });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('did not confirm that you own this email');
    expect(b.cookies.has('fd_session')).toBe(false);
    expect(await identities(w.userId)).toHaveLength(0);
  });

  it('keys on the verified email when the broker sends no provider id, but never on an unverified one', async () => {
    const w = await makeWorkspace();
    expect(signedIn(await ssoLogin(new SsoBrowser(brokerEnv), { email: w.email }))).toBe(true);
    expect((await identities(w.userId))[0]!.provider_user_id).toBe(`email:${w.email}`);
    const res = await ssoLogin(new SsoBrowser(brokerEnv), { email: w.email, verified: false });
    expect(res.status).toBe(400);
  });

  it('rejects a relay for another nonce, another provider, expired or garbled', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);

    await brokerStart(b);
    let res = await callback(b, await relay('some-other-nonce-123456', { email: w.email, sub: 's1' }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('expired or was started in another browser');

    let nonce = await brokerStart(b);
    res = await callback(b, await relay(nonce, { email: w.email, sub: 's1', provider: 'microsoft' }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('invalid or was already used');

    // Path provider differs from the one the flow was started for.
    nonce = await brokerStart(b, 'google');
    res = await callback(b, await relay(nonce, { email: w.email, sub: 's1', provider: 'microsoft' }), 'microsoft');
    expect(res.status).toBe(400);

    nonce = await brokerStart(b);
    res = await callback(b, await relay(nonce, { email: w.email, sub: 's1' }, -10));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('invalid or was already used');

    nonce = await brokerStart(b);
    res = await callback(b, 'not.a-relay');
    expect(res.status).toBe(400);

    // Signed with a different site's secret.
    nonce = await brokerStart(b);
    res = await callback(b, await signRelay('another-site-secret-xxxxxxxxxxxxxxxx', { email: w.email, provider: 'google', nonce, providerUserId: 's1' }));
    expect(res.status).toBe(400);

    // No flow cookie at all.
    const fresh = new SsoBrowser(brokerEnv);
    res = await callback(fresh, await relay(nonce, { email: w.email, sub: 's1' }));
    expect(res.status).toBe(400);

    expect(b.cookies.has('fd_session')).toBe(false);
    expect(await identities(w.userId)).toHaveLength(0);
  });

  it('accepts each relay only once', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    const nonce = await brokerStart(b);
    const stolen = b.clone(); // same flow cookie, e.g. copied from the victim's browser
    const r = await relay(nonce, { email: w.email, sub: uniq('sub') });
    expect(signedIn(await callback(b, r))).toBe(true);
    const replay = await callback(stolen, r);
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('already used');
    expect(stolen.cookies.has('fd_session')).toBe(false);
  });

  it('maps relay_error codes to friendly messages', async () => {
    const cases: [string, string][] = [
      ['unknown_site', 'not set up for this site'],
      ['email_not_verified', 'did not confirm that you own this email'],
      ['bad_state', 'expired or was started in another browser'],
      ['missing_code', 'cancelled or did not finish'],
      ['token_exchange_failed', 'Could not finish signing in with Google'],
      ['userinfo_failed', 'Could not finish signing in with Google'],
      ['provider_error:access_denied', 'Sign-in with Google was cancelled'],
      ['provider_error:server_error', 'Google could not sign you in (server_error)'],
    ];
    for (const [code, text] of cases) {
      const b = new SsoBrowser(brokerEnv);
      await brokerStart(b);
      const res = await b.get(`/auth/sso/google/callback?relay_error=${encodeURIComponent(code)}`);
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(text);
      expect(html).toContain('<form method="post" action="/login"');
    }
    // Whatever the broker or an attacker puts there is never reflected as markup.
    const b = new SsoBrowser(brokerEnv);
    await brokerStart(b);
    const html = await (await b.get(`/auth/sso/google/callback?relay_error=${encodeURIComponent('provider_error:<script>alert(1)</script>')}`)).text();
    expect(html).not.toContain('<script>alert');
  });

  it('only ever redirects to local paths after the callback', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    const nonce = await brokerStart(b);
    const r = await relay(nonce, { email: w.email, sub: uniq('sub') });
    const res = await b.get(`/auth/sso/google/callback?relay=${encodeURIComponent(r)}&next=https://evil.example&return=//evil.example`);
    expect(res.headers.get('Location')).toBe('/tickets');
  });

  it('applies two-factor to SSO sign-ins', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/account/2fa/start');
    const secret = (await env.DB.prepare('SELECT totp_pending FROM users WHERE id = ?1').bind(w.userId).first<{ totp_pending: string }>())!.totp_pending;
    await w.browser.post('/account/2fa/confirm', { code: await totpAt(secret, Math.floor(Date.now() / 30_000)) });

    const b = new SsoBrowser(brokerEnv);
    const res = await ssoLogin(b, { email: w.email, sub: uniq('sub') });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/login/2fa');
    expect(b.cookies.has('fd_session')).toBe(false);
    expect((await b.get('/tickets')).status).toBe(303);
    const ok = await b.post('/login/2fa', { code: await totpAt(secret, Math.floor(Date.now() / 30_000) + 1) });
    expect(ok.status).toBe(303);
    expect(ok.headers.get('Location')).toBe('/tickets');
    expect((await b.get('/tickets')).status).toBe(200);
  });

  it('refuses agents who were removed from the team, as password login does', async () => {
    const w = await makeWorkspace();
    const email = `${uniq('gone')}@example.com`;
    const token = await inviteToken(w, email);
    await new Browser().post(`/invite/${token}`, { name: 'Gone', password: 'agent password 123' });
    const id = (await userId(w.workspaceId, email))!;
    const sub = uniq('sub');
    expect(signedIn(await ssoLogin(new SsoBrowser(brokerEnv), { email, sub }))).toBe(true);
    expect(await identities(id)).toHaveLength(1);

    expect((await w.browser.post(`/settings/team/${id}/remove`)).status).toBe(303);
    expect(await identities(id)).toHaveLength(0);
    const res = await ssoLogin(new SsoBrowser(brokerEnv), { email, sub });
    expect(res.status).toBe(403);
  });

  it('lets collaborators sign in like password login does', async () => {
    const w = await makeWorkspace();
    const email = `${uniq('collab')}@example.com`;
    const token = await inviteToken(w, email, 'collaborator');
    await new Browser().post(`/invite/${token}`, { name: 'Collab', password: 'agent password 123' });
    const b = new SsoBrowser(brokerEnv);
    expect(signedIn(await ssoLogin(b, { email, sub: uniq('sub') }))).toBe(true);
    expect((await b.get('/tickets')).status).toBe(200);
    expect((await b.get('/settings')).status).toBe(403);
  });
});

describe('workspace picker', () => {
  async function twoWorkspaces() {
    const a = await makeWorkspace();
    const bws = await makeWorkspace();
    const other = await makeWorkspace();
    const email = `${uniq('multi')}@example.com`;
    for (const w of [a, bws]) {
      const token = await inviteToken(w, email);
      expect((await new Browser().post(`/invite/${token}`, { name: 'Multi', password: 'agent password 123' })).status).toBe(303);
    }
    return { a, b: bws, other, email };
  }

  it('lists the matching workspaces and only lets you pick one of them', async () => {
    const { a, b: wb, other, email } = await twoWorkspaces();
    const br = new SsoBrowser(brokerEnv);
    const sub = uniq('sub');
    const page = await ssoLogin(br, { email, sub });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Choose a workspace');
    expect(html).toContain(`value="${a.workspaceId}"`);
    expect(html).toContain(`value="${wb.workspaceId}"`);
    expect(html).not.toContain(other.workspaceId);
    expect(br.cookies.has('fd_session')).toBe(false);

    // CSRF is required.
    expect((await br.post('/auth/sso/pick', { workspace: wb.workspaceId }, { csrf: false })).status).toBe(403);
    // A workspace outside the signed list is refused (and the list is spent).
    const outside = await br.post('/auth/sso/pick', { workspace: other.workspaceId });
    expect(outside.status).toBe(403);
    expect(br.cookies.has('fd_session')).toBe(false);
    expect((await br.post('/auth/sso/pick', { workspace: wb.workspaceId })).status).toBe(400);

    // Without the signed list, the form value proves nothing.
    expect((await new SsoBrowser(brokerEnv).post('/auth/sso/pick', { workspace: wb.workspaceId })).status).toBe(400);

    await ssoLogin(br, { email, sub });
    const ok = await br.post('/auth/sso/pick', { workspace: wb.workspaceId });
    expect(signedIn(ok)).toBe(true);
    const session = await env.DB.prepare('SELECT workspace_id FROM sessions ORDER BY created_at DESC LIMIT 1').first<{ workspace_id: string }>();
    expect(session!.workspace_id).toBe(wb.workspaceId);
    // Only the chosen workspace got the link.
    const bId = (await userId(wb.workspaceId, email))!;
    const aId = (await userId(a.workspaceId, email))!;
    expect(await identities(bId)).toHaveLength(1);
    expect(await identities(aId)).toHaveLength(0);
  });

  it('rejects a tampered picker cookie', async () => {
    const { other, email } = await twoWorkspaces();
    const br = new SsoBrowser(brokerEnv);
    await ssoLogin(br, { email, sub: uniq('sub') });
    const [body, sig] = br.cookies.get('fd_sso_pick')!.split('.');
    const payload = JSON.parse(atob(body!.replace(/-/g, '+').replace(/_/g, '/')));
    const inner = JSON.parse(payload.s);
    inner.c.push({ w: other.workspaceId, u: other.userId });
    payload.s = JSON.stringify(inner);
    const forged = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    br.cookies.set('fd_sso_pick', `${forged}.${sig}`);
    const res = await br.post('/auth/sso/pick', { workspace: other.workspaceId });
    expect(res.status).toBe(400);
    expect(br.cookies.has('fd_session')).toBe(false);
  });
});

describe('tenant isolation', () => {
  it('an identity linked in workspace A never signs in to workspace B', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const sub = uniq('sub');
    expect(signedIn(await ssoLogin(new SsoBrowser(brokerEnv), { email: a.email, sub }))).toBe(true);

    // Same Google account now claims B's owner's (verified) address: the link wins, B stays closed.
    const br = new SsoBrowser(brokerEnv);
    expect(signedIn(await ssoLogin(br, { email: b.email, sub }))).toBe(true);
    const s = await env.DB.prepare('SELECT workspace_id, user_id FROM sessions ORDER BY created_at DESC LIMIT 1').first<{ workspace_id: string; user_id: string }>();
    expect(s).toEqual({ workspace_id: a.workspaceId, user_id: a.userId });
    expect(await identities(b.userId)).toHaveLength(0);

    // B's owner can't unlink A's identity.
    const idA = (await identities(a.userId))[0]!.id;
    const bOwner = await loginAs(brokerEnv, b.email, b.password);
    expect((await bOwner.post(`/account/sso/${idA}/unlink`)).status).toBe(404);
    expect(await identities(a.userId)).toHaveLength(1);
  });
});

describe('invites', () => {
  it('offers SSO on the invite page and creates the agent only for the invited, verified email', async () => {
    const w = await makeWorkspace();
    const email = `${uniq('new')}@example.com`;
    const token = await inviteToken(w, email, 'admin');
    const b = new SsoBrowser(brokerEnv);
    const page = await (await b.get(`/invite/${token}`)).text();
    expect(page).toContain(`action="/invite/${token}/sso/google"`);
    expect(page).toContain('Accept with Microsoft');

    // CSRF on the start POST.
    expect((await b.post(`/invite/${token}/sso/google`, {}, { csrf: false })).status).toBe(403);

    // Someone else's Google account.
    let nonce = await brokerStart(b, 'google', `/invite/${token}/sso/google`, {});
    let res = await callback(b, await relay(nonce, { email: 'someone.else@example.com', sub: uniq('sub') }));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('but this invite is for');
    expect(await userId(w.workspaceId, email)).toBeUndefined();

    // The right address, but unverified.
    nonce = await brokerStart(b, 'google', `/invite/${token}/sso/google`, {});
    res = await callback(b, await relay(nonce, { email, sub: uniq('sub'), verified: false }));
    expect(res.status).toBe(403);
    expect(await userId(w.workspaceId, email)).toBeUndefined();

    const sub = uniq('sub');
    nonce = await brokerStart(b, 'google', `/invite/${token}/sso/google`, {});
    res = await callback(b, await relay(nonce, { email: email.toUpperCase(), sub }));
    expect(signedIn(res)).toBe(true);
    const u = await env.DB.prepare('SELECT u.id, u.name, u.password_hash, m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.workspace_id = ?1 AND u.email = ?2')
      .bind(w.workspaceId, email)
      .first<{ id: string; name: string; password_hash: string; role: string }>();
    expect(u).toMatchObject({ name: email.split('@')[0], role: 'admin' });
    expect(u!.password_hash).toMatch(/^sso-only\$/);
    expect(await identities(u!.id)).toHaveLength(1);
    expect(await auditActions(w.workspaceId)).toEqual(['sso.invite_denied', 'sso.invite_denied', 'sso.invite', 'sso.link']);

    // The invite is spent, and no password opens the account.
    expect((await new Browser().get(`/invite/${token}`)).status).toBe(404);
    expect((await new Browser().post('/login', { email, password: 'sso-only' })).status).toBe(401);
    // Next time, SSO alone signs in.
    expect(signedIn(await ssoLogin(new SsoBrowser(brokerEnv), { email, sub }))).toBe(true);
  });
});

describe('account linking', () => {
  it('links to the current agent only after the password, mails a notice, and unlinks', async () => {
    const w = await makeWorkspace();
    const b = await loginAs(brokerEnv, w.email, w.password);
    const page = await (await b.get('/account')).text();
    expect(page).toContain('Sign in with Google or Microsoft');
    expect(page).toContain('Link Google');

    expect((await b.post('/account/sso/link', { provider: 'google', password: w.password }, { csrf: false })).status).toBe(403);
    let res = await b.post('/account/sso/link', { provider: 'google', password: 'wrong password!' });
    expect(res.headers.get('Location')).toBe('/account?sso=wrong_password#sso');

    const sub = uniq('sub');
    const nonce = await brokerStart(b, 'google', '/account/sso/link', { provider: 'google', password: w.password });
    // The identity's address may differ from the account's: it is keyed by the provider id.
    res = await callback(b, await relay(nonce, { email: 'personal@gmail.example', sub, verified: false }));
    expect(res.headers.get('Location')).toBe('/account?sso=linked#sso');
    const ids = await identities(w.userId);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatchObject({ provider: 'google', provider_user_id: sub, email: 'personal@gmail.example' });
    const html = await (await b.get('/account?sso=linked')).text();
    expect(html).toContain('Account linked');
    expect(html).toContain('personal@gmail.example');
    const mail = await env.DB.prepare('SELECT subject FROM outbox WHERE workspace_id = ?1 ORDER BY created_at DESC LIMIT 1').bind(w.workspaceId).first<{ subject: string }>();
    expect(mail!.subject).toContain('New sign-in method');

    // That identity now signs in, though its email is unverified: it is linked.
    expect(signedIn(await ssoLogin(new SsoBrowser(brokerEnv), { email: 'personal@gmail.example', sub, verified: false }))).toBe(true);

    // Unlink (CSRF-protected); the agent still has a password, so it is allowed.
    expect((await b.post(`/account/sso/${ids[0]!.id}/unlink`, {}, { csrf: false })).status).toBe(403);
    res = await b.post(`/account/sso/${ids[0]!.id}/unlink`);
    expect(res.headers.get('Location')).toBe('/account?sso=unlinked#sso');
    expect(await identities(w.userId)).toHaveLength(0);
    expect(await auditActions(w.workspaceId)).toEqual(['sso.link', 'sso.login', 'sso.unlink']);
  });

  it('refuses an identity already linked to another teammate', async () => {
    const w = await makeWorkspace();
    const email = `${uniq('mate')}@example.com`;
    const token = await inviteToken(w, email);
    await new Browser().post(`/invite/${token}`, { name: 'Mate', password: 'agent password 123' });
    const sub = uniq('sub');
    expect(signedIn(await ssoLogin(new SsoBrowser(brokerEnv), { email, sub }))).toBe(true);

    const owner = await loginAs(brokerEnv, w.email, w.password);
    const nonce = await brokerStart(owner, 'google', '/account/sso/link', { provider: 'google', password: w.password });
    const res = await callback(owner, await relay(nonce, { email, sub }));
    expect(res.headers.get('Location')).toBe('/account?sso=link_conflict#sso');
    expect(await identities(w.userId)).toHaveLength(0);
    expect(await auditActions(w.workspaceId)).toContain('sso.link_denied');
  });

  it('finishes a link only in the session that started it', async () => {
    const w = await makeWorkspace();
    const b = await loginAs(brokerEnv, w.email, w.password);
    const nonce = await brokerStart(b, 'google', '/account/sso/link', { provider: 'google', password: w.password });
    await b.post('/logout');
    await b.post('/login', { email: w.email, password: w.password });
    const res = await callback(b, await relay(nonce, { email: w.email, sub: uniq('sub') }));
    expect(res.headers.get('Location')).toBe('/account?sso=link_session#sso');
    expect(await identities(w.userId)).toHaveLength(0);

    // Signed out by the time the provider answers: nothing is linked or signed in.
    const nonce2 = await brokerStart(b, 'google', '/account/sso/link', { provider: 'google', password: w.password });
    await b.post('/logout');
    const res2 = await callback(b, await relay(nonce2, { email: w.email, sub: uniq('sub') }));
    expect(res2.status).toBe(403);
    expect(b.cookies.has('fd_session')).toBe(false);
    expect(await identities(w.userId)).toHaveLength(0);
  });

  it('records a failed link and says so', async () => {
    const w = await makeWorkspace();
    const b = await loginAs(brokerEnv, w.email, w.password);
    await brokerStart(b, 'google', '/account/sso/link', { provider: 'google', password: w.password });
    const res = await b.get('/auth/sso/google/callback?relay_error=provider_error:access_denied');
    expect(res.headers.get('Location')).toBe('/account?sso=link_cancelled#sso');
    expect(await auditActions(w.workspaceId)).toEqual(['sso.link_failed']);
  });

  it('will not unlink the last sign-in method of an agent without a password', async () => {
    const w = await makeWorkspace();
    const email = `${uniq('ssoonly')}@example.com`;
    const token = await inviteToken(w, email);
    const b = new SsoBrowser(brokerEnv);
    const nonce = await brokerStart(b, 'google', `/invite/${token}/sso/google`, {});
    expect(signedIn(await callback(b, await relay(nonce, { email, sub: uniq('sub') })))).toBe(true);
    const id = (await userId(w.workspaceId, email))!;
    const [ident] = await identities(id);
    const page = await (await b.get('/account')).text();
    expect(page).toContain('You have no password yet');
    expect(page).not.toContain('Current password <input name="password"');
    const res = await b.post(`/account/sso/${ident!.id}/unlink`);
    expect(res.headers.get('Location')).toBe('/account?sso=unlink_last#sso');
    expect(await identities(id)).toHaveLength(1);

    // A fresh session may link a second one without a password; then unlinking the first is fine.
    const n2 = await brokerStart(b, 'microsoft', '/account/sso/link', { provider: 'microsoft' });
    expect((await callback(b, await relay(n2, { email, sub: uniq('ms'), provider: 'microsoft' }), 'microsoft')).headers.get('Location')).toBe('/account?sso=linked#sso');
    expect((await b.post(`/account/sso/${ident!.id}/unlink`)).headers.get('Location')).toBe('/account?sso=unlinked#sso');

    // An old session without a password can't add new ways in.
    await env.DB.prepare('UPDATE sessions SET created_at = created_at - 3600000 WHERE user_id = ?1').bind(id).run();
    const stale = await b.post('/account/sso/link', { provider: 'google' });
    expect(stale.headers.get('Location')).toBe('/account?sso=stale_session#sso');
  });

  it('ignores unknown message codes on the account page', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.get('/account?sso=constructor');
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('flash error');
  });
});

// --- Direct mode -----------------------------------------------------------

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function msIdToken(claims: Record<string, unknown>): string {
  const tid = 'tenant-1';
  const body = { aud: 'ms-client', exp: Math.floor(Date.now() / 1000) + 600, tid, iss: `https://login.microsoftonline.com/${tid}/v2.0`, ...claims };
  return `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify(body))}.sig`;
}

/** Fakes the provider endpoints; records what flaredesk sent. */
function mockProviders(user: { google?: Record<string, unknown>; graph?: Record<string, unknown>; idToken?: string }) {
  const calls: { url: string; body: string }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, body: init?.body ? String(init.body) : '' });
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'g-access' });
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json(user.google ?? {});
    if (url.startsWith('https://login.microsoftonline.com/')) return Response.json({ access_token: 'm-access', ...(user.idToken ? { id_token: user.idToken } : {}) });
    if (url === 'https://graph.microsoft.com/v1.0/me') return Response.json(user.graph ?? {});
    return new Response('unexpected', { status: 500 });
  });
  return calls;
}

async function directStart(b: SsoBrowser, provider: 'google' | 'microsoft'): Promise<string> {
  const res = await b.get(`/auth/sso/${provider}`);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get('Location')!);
  expect(loc.searchParams.get('redirect_uri')).toBe(`https://desk.test/auth/sso/${provider}/callback`);
  expect(b.cookies.has('fd_sso_state')).toBe(true);
  return loc.searchParams.get('state')!;
}

describe('direct mode', () => {
  it('signs in with Google using the install’s own client', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(directEnv);
    const res0 = await b.get('/auth/sso/google');
    const loc = new URL(res0.headers.get('Location')!);
    expect(loc.origin).toBe('https://accounts.google.com');
    expect(loc.searchParams.get('client_id')).toBe('google-client');
    const state = loc.searchParams.get('state')!;

    const sub = uniq('gsub');
    const calls = mockProviders({ google: { sub, email: w.email, email_verified: true } });
    const res = await b.get(`/auth/sso/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(signedIn(res)).toBe(true);
    expect(res.headers.getSetCookie().some((c) => c.startsWith('fd_sso_state=;') && /Max-Age=0/.test(c))).toBe(true);
    expect(calls[0]!.body).toContain('redirect_uri=https%3A%2F%2Fdesk.test%2Fauth%2Fsso%2Fgoogle%2Fcallback');
    expect((await identities(w.userId))[0]).toMatchObject({ provider: 'google', provider_user_id: sub });
  });

  it('rejects a state that does not match the cookie', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(directEnv);
    await directStart(b, 'google');
    const calls = mockProviders({ google: { sub: 'x', email: w.email, email_verified: true } });
    const res = await b.get('/auth/sso/google/callback?code=abc&state=forged');
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('expired or was started in another browser');
    expect(calls).toHaveLength(0);
  });

  it('treats a Google email without email_verified as unverified', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(directEnv);
    const state = await directStart(b, 'google');
    mockProviders({ google: { sub: uniq('g'), email: w.email } });
    const res = await b.get(`/auth/sso/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(403);
    expect(await identities(w.userId)).toHaveLength(0);
  });

  it('trusts a Microsoft email only with the xms_edov claim', async () => {
    const w = await makeWorkspace();
    // Graph's mail field alone is free text: not used to match.
    let b = new SsoBrowser(directEnv);
    let state = await directStart(b, 'microsoft');
    mockProviders({ graph: { id: 'ms-oid-1', mail: w.email }, idToken: msIdToken({ email: w.email }) });
    let res = await b.get(`/auth/sso/microsoft/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(403);
    expect(await identities(w.userId)).toHaveLength(0);
    vi.restoreAllMocks();

    b = new SsoBrowser(directEnv);
    state = await directStart(b, 'microsoft');
    mockProviders({ graph: { id: 'ms-oid-2', mail: 'whatever@example.com' }, idToken: msIdToken({ email: w.email, xms_edov: true }) });
    res = await b.get(`/auth/sso/microsoft/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(signedIn(res)).toBe(true);
    expect((await identities(w.userId))[0]).toMatchObject({ provider: 'microsoft', provider_user_id: 'ms-oid-2' });
  });

  it('maps provider errors and failed token exchanges', async () => {
    const b = new SsoBrowser(directEnv);
    let state = await directStart(b, 'google');
    let res = await b.get(`/auth/sso/google/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    expect(await res.text()).toContain('Sign-in with Google was cancelled');

    state = await directStart(b, 'google');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 400 }));
    res = await b.get(`/auth/sso/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(await res.text()).toContain('Could not finish signing in with Google');
  });

  it('defaults the Microsoft tenant to common and honours MICROSOFT_TENANT_ID', async () => {
    let res = await new SsoBrowser(directEnv).get('/auth/sso/microsoft');
    expect(res.headers.get('Location')).toMatch(/^https:\/\/login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize\?/);
    res = await new SsoBrowser({ ...directEnv, MICROSOFT_TENANT_ID: 'contoso.onmicrosoft.com' } as Env).get('/auth/sso/microsoft');
    expect(res.headers.get('Location')).toMatch(/^https:\/\/login\.microsoftonline\.com\/contoso\.onmicrosoft\.com\//);
  });
});
