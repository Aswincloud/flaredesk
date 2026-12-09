import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { blockSender } from '../src/lib/blocklist';
import { scoped } from '../src/lib/db';
import { PORTAL_TTL_MS } from '../src/lib/portal';
import { FLOW_COOKIE, readFlow, signFlow, ssoMode, ssoSecret } from '../src/lib/sso';
import { Browser, makeWorkspace, uniq, type TestWorkspace } from './helpers';
import { BROKER, brokerEnv, callback, directEnv, mockProviders, relay, SsoBrowser, type Who } from './sso-helpers';

// "Continue with Google / Microsoft" on the customer portal. The owner's rule:
// a customer must not see all tickets by signing in, only create or view their
// own. So the round trip ends in exactly what the emailed magic link gives: a
// contact-scoped portal token, never a session.

afterEach(() => {
  vi.restoreAllMocks();
});

async function rows<T>(sql: string, ...p: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...p).all<T>()).results;
}

async function count(sql: string, ...p: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...p).first<{ n: number }>())!.n;
}

/** Starts from the portal page's link and returns the nonce the (mock) broker got. */
async function portalStart(b: SsoBrowser, slug: string, provider = 'google'): Promise<string> {
  const res = await b.get(`/w/${slug}/portal/sso/${provider}`);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get('Location')!);
  expect(`${loc.origin}${loc.pathname}`).toBe(`${BROKER}/api/oauth/${provider}/start`);
  return loc.searchParams.get('nonce')!;
}

/** Whole round trip on a workspace's portal; returns the callback response. */
async function portalSso(b: SsoBrowser, slug: string, who: Who): Promise<Response> {
  const provider = who.provider ?? 'google';
  const nonce = await portalStart(b, slug, provider);
  return callback(b, await relay(nonce, who), provider);
}

function portalPath(res: Response): string {
  expect(res.status).toBe(303);
  const loc = res.headers.get('Location')!;
  expect(loc).toMatch(/^\/p\/[A-Za-z0-9_-]+$/);
  return loc;
}

/** A requester with one ticket (through the public web form, like a real customer). */
async function requester(w: TestWorkspace, email: string, subject: string): Promise<number> {
  await new Browser().post(`/w/${w.slug}/new`, { name: email.split('@')[0]!, email, subject, body: 'Please help' });
  return (await rows<{ number: number }>('SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = ?2', w.workspaceId, subject))[0]!.number;
}

const noSessionCookie = (res: Response) => !res.headers.getSetCookie().some((c) => c.startsWith('fd_session='));

async function agentSideCounts() {
  return {
    users: await count('SELECT COUNT(*) AS n FROM users'),
    sessions: await count('SELECT COUNT(*) AS n FROM sessions'),
    memberships: await count('SELECT COUNT(*) AS n FROM memberships'),
    identities: await count('SELECT COUNT(*) AS n FROM user_identities'),
  };
}

describe('portal SSO: the portal page', () => {
  it('shows no buttons when SSO is off', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(env as Env);
    const html = await (await b.get(`/w/${w.slug}/portal`)).text();
    expect(html).toContain(`action="/w/${w.slug}/portal"`);
    expect(html).not.toContain('Continue with');
    expect(html).not.toContain('sso-divider');
    expect((await b.get(`/w/${w.slug}/portal/sso/google`)).status).toBe(404);
  });

  it('offers each configured provider as a plain link next to the email form', async () => {
    const w = await makeWorkspace();
    const html = await (await new SsoBrowser(brokerEnv).get(`/w/${w.slug}/portal`)).text();
    expect(html).toContain(`<a class="button secondary sso-btn" href="/w/${w.slug}/portal/sso/google">`);
    expect(html).toContain(`href="/w/${w.slug}/portal/sso/microsoft"`);
    expect(html).toContain('Continue with Google');
    expect(html).toContain('or get a link by email');
    expect(html).toContain('<svg class="sso-logo"');
    // Links, not forms: CSP form-action 'self' would block a POST that redirects off-site.
    expect(html).not.toMatch(/<form[^>]+portal\/sso/);
    // The email form is still there.
    expect(html).toContain(`<form method="post" action="/w/${w.slug}/portal"`);

    const onlyGoogle = { ...env, GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 's' } as Env;
    const direct = await (await new SsoBrowser(onlyGoogle).get(`/w/${w.slug}/portal`)).text();
    expect(direct).toContain('Continue with Google');
    expect(direct).not.toContain('Continue with Microsoft');
  });

  it("speaks the visitor's language", async () => {
    const w = await makeWorkspace();
    const html = await (await new SsoBrowser(brokerEnv).fetch(`/w/${w.slug}/portal`, { headers: { 'Accept-Language': 'de-DE,de;q=0.9' } })).text();
    expect(html).toContain('Weiter mit Google');
    expect(html).toContain('oder Link per E-Mail erhalten');
  });
});

describe('portal SSO: start', () => {
  it('sets the signed flow cookie for this workspace and redirects to the broker', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    // A forged Host and extra parameters don't change where the broker sends the user back.
    const res = await b.fetch(`https://evil.example/w/${w.slug}/portal/sso/google?return=https://evil.example/x&w=other`);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('Location')!);
    expect(loc.origin).toBe(BROKER);
    // Same callback as agent sign-in: nothing new to register at the broker.
    expect(loc.searchParams.get('return')).toBe('https://desk.test/auth/sso/google/callback');
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${FLOW_COOKIE}=`))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/Max-Age=600/i);
    const mode = ssoMode(brokerEnv)!;
    const flow = await readFlow(await ssoSecret(brokerEnv, mode), b.cookies.get(FLOW_COOKIE));
    expect(flow).toMatchObject({ p: 'google', n: loc.searchParams.get('nonce'), i: { k: 'portal', w: w.workspaceId } });
  });

  it('redirects to the provider in direct mode, with the shared callback URL', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(directEnv);
    const res = await b.get(`/w/${w.slug}/portal/sso/microsoft`);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('Location')!);
    expect(loc.origin).toBe('https://login.microsoftonline.com');
    expect(loc.searchParams.get('redirect_uri')).toBe('https://desk.test/auth/sso/microsoft/callback');
    expect(b.cookies.has('fd_sso_state')).toBe(true);
    expect(b.cookies.has(FLOW_COOKIE)).toBe(true);
  });

  it('404s for unknown workspaces and providers', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    expect((await b.get('/w/no-such-desk/portal/sso/google')).status).toBe(404);
    expect((await b.get(`/w/${w.slug}/portal/sso/github`)).status).toBe(404);
    expect(b.cookies.has(FLOW_COOKIE)).toBe(false);
  });

  it('rate limits starts per IP, on the portal page', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    let res: Response | undefined;
    for (let i = 0; i < 32; i++) res = await b.get(`/w/${w.slug}/portal/sso/google`);
    expect(res!.status).toBe(429);
    const html = await res!.text();
    expect(html).toContain('Too many attempts');
    expect(html).toContain(`action="/w/${w.slug}/portal"`);
  });
});

describe('portal SSO: callback', () => {
  it("lands an existing customer on their own portal: only their tickets, no internal notes", async () => {
    const w = await makeWorkspace();
    const alice = `alice-${uniq()}@customer.test`;
    const mine = await requester(w, alice, 'Alice printer jam');
    await requester(w, `bob-${uniq()}@customer.test`, 'Bob refund request');
    await w.browser.post(`/tickets/${mine}/messages`, { kind: 'note', body: 'Internal: customer is on the old plan' });
    await w.browser.post(`/tickets/${mine}/messages`, { kind: 'reply', body: 'We sent a new cartridge' });
    const contactId = (await rows<{ id: string }>('SELECT id FROM contacts WHERE workspace_id = ?1 AND email = ?2', w.workspaceId, alice))[0]!.id;
    const contactsBefore = await count('SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1', w.workspaceId);

    const b = new SsoBrowser(brokerEnv);
    // The provider may report the address in any case.
    const res = await portalSso(b, w.slug, { email: alice.toUpperCase(), sub: uniq('g') });
    const path = portalPath(res);
    expect(noSessionCookie(res)).toBe(true);
    expect(await count('SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1', w.workspaceId)).toBe(contactsBefore);

    // A full (contact-scoped) token with the magic link's lifetime.
    const tok = (await rows<{ contact_id: string; ticket_id: string | null; expires_at: number; created_at: number }>(
      'SELECT contact_id, ticket_id, expires_at, created_at FROM portal_tokens WHERE workspace_id = ?1 ORDER BY rowid DESC LIMIT 1',
      w.workspaceId,
    ))[0]!;
    expect(tok).toMatchObject({ contact_id: contactId, ticket_id: null });
    expect(tok.expires_at - tok.created_at).toBe(PORTAL_TTL_MS);

    const home = await (await b.get(path)).text();
    expect(home).toContain('Alice printer jam');
    expect(home).not.toContain('Bob refund request');
    const page = await (await b.get(`${path}/t/${mine}`)).text();
    expect(page).toContain('We sent a new cartridge');
    expect(page).not.toContain('customer is on the old plan');
    const bobs = (await rows<{ number: number }>("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Bob refund request'", w.workspaceId))[0]!.number;
    expect((await b.get(`${path}/t/${bobs}`)).status).toBe(404);

    const audit = await rows<{ action: string; detail: string; actor_id: string }>(
      "SELECT action, detail, actor_id FROM audit_log WHERE workspace_id = ?1 AND action LIKE 'portal.sso%'",
      w.workspaceId,
    );
    expect(audit).toEqual([{ action: 'portal.sso_login', detail: 'Google (@customer.test)', actor_id: contactId }]);
    expect(JSON.stringify(audit)).not.toContain(path.slice(3));
  });

  it('creates the contact for a new email and lands on an empty portal that can open a request', async () => {
    const w = await makeWorkspace();
    const email = `new-${uniq()}@customer.test`;
    const b = new SsoBrowser(brokerEnv);
    const path = portalPath(await portalSso(b, w.slug, { email, sub: uniq('g') }));
    const contact = (await rows<{ id: string; name: string | null }>('SELECT id, name FROM contacts WHERE workspace_id = ?1 AND email = ?2', w.workspaceId, email))[0]!;
    expect(contact).toBeTruthy();
    const home = await (await b.get(path)).text();
    expect(home).toContain('No requests yet.');
    expect(home).toContain(`${path}/new`);

    const res = await b.post(`${path}/new`, { subject: 'First question', body: 'How do I export?' });
    expect(res.status).toBe(303);
    const t = (await rows<{ contact_id: string; requester_verified: number }>(
      "SELECT contact_id, requester_verified FROM tickets WHERE workspace_id = ?1 AND subject = 'First question'",
      w.workspaceId,
    ))[0]!;
    // Same as a request from the emailed link: the address is proven.
    expect(t).toEqual({ contact_id: contact.id, requester_verified: 1 });
    expect((await rows<{ detail: string }>("SELECT detail FROM audit_log WHERE workspace_id = ?1 AND action = 'portal.sso_login'", w.workspaceId))[0]!.detail).toBe(
      'Google (@customer.test), new contact',
    );
  });

  it('refuses an unverified email and creates nothing', async () => {
    const w = await makeWorkspace();
    const email = `unverified-${uniq()}@customer.test`;
    const b = new SsoBrowser(brokerEnv);
    const res = await portalSso(b, w.slug, { email, sub: uniq('ms'), provider: 'microsoft', verified: false });
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain('Microsoft did not confirm that you own this email address');
    expect(html).toContain('Get a link by email instead');
    // The portal page, not the agent login page.
    expect(html).toContain(`action="/w/${w.slug}/portal"`);
    expect(html).not.toContain('action="/login"');
    expect(await count('SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1 AND email = ?2', w.workspaceId, email)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM portal_tokens WHERE workspace_id = ?1', w.workspaceId)).toBe(0);
    expect((await rows<{ detail: string }>("SELECT detail FROM audit_log WHERE workspace_id = ?1 AND action = 'portal.sso_denied'", w.workspaceId))[0]!.detail).toBe(
      'Microsoft: email not verified (@customer.test)',
    );
  });

  it('refuses an unverified Google email in direct mode too', async () => {
    const w = await makeWorkspace();
    const email = `direct-${uniq()}@customer.test`;
    const b = new SsoBrowser(directEnv);
    const start = await b.get(`/w/${w.slug}/portal/sso/google`);
    const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
    mockProviders({ google: { sub: uniq('g'), email } });
    const res = await b.get(`/auth/sso/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(403);
    expect(await count('SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1 AND email = ?2', w.workspaceId, email)).toBe(0);
  });

  it('signs in with a verified Google email in direct mode', async () => {
    const w = await makeWorkspace();
    const email = `direct-ok-${uniq()}@customer.test`;
    await requester(w, email, 'Direct mode ticket');
    const b = new SsoBrowser(directEnv);
    const start = await b.get(`/w/${w.slug}/portal/sso/google`);
    const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
    mockProviders({ google: { sub: uniq('g'), email, email_verified: true } });
    const res = await b.get(`/auth/sso/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(await (await b.get(portalPath(res))).text()).toContain('Direct mode ticket');
  });

  it('refuses a blocked sender, with the wording the portal uses', async () => {
    const w = await makeWorkspace();
    const email = `spammer-${uniq()}@customer.test`;
    await requester(w, email, 'Buy my stuff');
    await blockSender(scoped(env.DB, w.workspaceId), email, null);
    // The web form already issued its own links; none may be added.
    const tokens = await count('SELECT COUNT(*) AS n FROM portal_tokens WHERE workspace_id = ?1', w.workspaceId);
    const b = new SsoBrowser(brokerEnv);
    const res = await portalSso(b, w.slug, { email, sub: uniq('g') });
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain('Requests from this address are not being accepted.');
    expect(html).toContain(`action="/w/${w.slug}/portal"`);
    expect(await count('SELECT COUNT(*) AS n FROM portal_tokens WHERE workspace_id = ?1', w.workspaceId)).toBe(tokens);

    // A blocked domain too, and no contact is created for it.
    await blockSender(scoped(env.DB, w.workspaceId), '@blocked-domain.test', null);
    const fresh = `x-${uniq()}@blocked-domain.test`;
    expect((await portalSso(new SsoBrowser(brokerEnv), w.slug, { email: fresh, sub: uniq('g') })).status).toBe(403);
    expect(await count('SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1 AND email = ?2', w.workspaceId, fresh)).toBe(0);
  });

  it('takes the workspace from the signed intent only: a tampered or forged cookie is rejected', async () => {
    const a = await makeWorkspace();
    const other = await makeWorkspace();
    const email = `swap-${uniq()}@customer.test`;
    await requester(other, email, 'Ticket in the other desk');

    // Query parameters naming another workspace are ignored.
    let b = new SsoBrowser(brokerEnv);
    let nonce = await portalStart(b, a.slug);
    let res = await b.get(`/auth/sso/google/callback?relay=${encodeURIComponent(await relay(nonce, { email, sub: uniq('g') }))}&w=${other.workspaceId}&slug=${other.slug}`);
    let path = portalPath(res);
    expect((await rows<{ workspace_id: string }>('SELECT workspace_id FROM portal_tokens ORDER BY rowid DESC LIMIT 1'))[0]!.workspace_id).toBe(a.workspaceId);
    expect(await (await b.get(path)).text()).not.toContain('Ticket in the other desk');

    // Editing the cookie's workspace breaks the signature.
    b = new SsoBrowser(brokerEnv);
    nonce = await portalStart(b, a.slug);
    const [body, sig] = b.cookies.get(FLOW_COOKIE)!.split('.');
    const payload = JSON.parse(atob(body!.replace(/-/g, '+').replace(/_/g, '/')));
    payload.s = payload.s.replace(a.workspaceId, other.workspaceId);
    const forgedBody = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    b.cookies.set(FLOW_COOKIE, `${forgedBody}.${sig}`);
    const tokensBefore = await count('SELECT COUNT(*) AS n FROM portal_tokens');
    res = await callback(b, await relay(nonce, { email, sub: uniq('g') }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('expired or was started in another browser');

    // So is one signed with any other key.
    b = new SsoBrowser(brokerEnv);
    nonce = await portalStart(b, a.slug);
    b.cookies.set(FLOW_COOKIE, await signFlow('not-the-real-key-0123456789abcdef', { n: nonce, p: 'google', i: { k: 'portal', w: other.workspaceId } }));
    res = await callback(b, await relay(nonce, { email, sub: uniq('g') }));
    expect(res.status).toBe(400);
    expect(await count('SELECT COUNT(*) AS n FROM portal_tokens')).toBe(tokensBefore);

    // A malformed intent signed with the real key is rejected as well.
    const secret = await ssoSecret(brokerEnv, ssoMode(brokerEnv)!);
    b = new SsoBrowser(brokerEnv);
    nonce = await portalStart(b, a.slug);
    b.cookies.set(FLOW_COOKIE, await signFlow(secret, { n: nonce, p: 'google', i: { k: 'portal' } as never }));
    expect((await callback(b, await relay(nonce, { email, sub: uniq('g') }))).status).toBe(400);
    expect(await count('SELECT COUNT(*) AS n FROM portal_tokens')).toBe(tokensBefore);
  });

  it('creates no session, user, membership or identity', async () => {
    const w = await makeWorkspace();
    const before = await agentSideCounts();
    const b = new SsoBrowser(brokerEnv);
    const res = await portalSso(b, w.slug, { email: `plain-${uniq()}@customer.test`, sub: uniq('g') });
    portalPath(res);
    expect(noSessionCookie(res)).toBe(true);
    expect(b.cookies.has('fd_session')).toBe(false);
    expect(await agentSideCounts()).toEqual(before);
  });

  it('accepts each relay only once', async () => {
    const w = await makeWorkspace();
    const email = `replay-${uniq()}@customer.test`;
    const b = new SsoBrowser(brokerEnv);
    const nonce = await portalStart(b, w.slug);
    const r = await relay(nonce, { email, sub: uniq('g') });
    const twin = b.clone();
    portalPath(await callback(b, r));
    // Same relay, same (still valid) flow cookie in a copied browser.
    const again = await callback(twin, r);
    expect(again.status).toBe(400);
    const html = await again.text();
    expect(html).toContain('invalid or was already used');
    expect(html).toContain(`action="/w/${w.slug}/portal"`);
    expect(await count('SELECT COUNT(*) AS n FROM portal_tokens WHERE workspace_id = ?1', w.workspaceId)).toBe(1);
  });

  it("keeps a workspace's customers out of other workspaces", async () => {
    const a = await makeWorkspace();
    const other = await makeWorkspace();
    const email = `both-${uniq()}@customer.test`;
    const inA = await requester(a, email, 'Question for desk A');
    const inB = await requester(other, email, 'Question for desk B');
    await requester(other, `someone-${uniq()}@customer.test`, 'Someone else at B');

    const b = new SsoBrowser(brokerEnv);
    const path = portalPath(await portalSso(b, a.slug, { email, sub: uniq('g') }));
    const home = await (await b.get(path)).text();
    expect(home).toContain('Question for desk A');
    expect(home).not.toContain('Question for desk B');
    expect(home).not.toContain('Someone else at B');
    // Ticket numbers restart per workspace: B's number only ever resolves inside A.
    for (const n of [inB, inB + 1, inB + 2]) {
      const r = await b.get(`${path}/t/${n}`);
      if (r.status === 200) expect(await r.text()).not.toMatch(/desk B|Someone else at B/);
      else expect(r.status).toBe(404);
    }
    expect(await (await b.get(`${path}/t/${inA}`)).text()).toContain('Question for desk A');
  });

  it("gives an agent's own address the customer view only", async () => {
    const w = await makeWorkspace();
    await requester(w, `cust-${uniq()}@customer.test`, 'Private customer ticket');
    const before = await agentSideCounts();
    const b = new SsoBrowser(brokerEnv);
    const res = await portalSso(b, w.slug, { email: w.email, sub: uniq('g') });
    const path = portalPath(res);
    expect(noSessionCookie(res)).toBe(true);
    const home = await (await b.get(path)).text();
    expect(home).toContain('No requests yet.');
    expect(home).not.toContain('Private customer ticket');
    // Still no way into the agent app.
    const app = await b.get('/tickets');
    expect([302, 303]).toContain(app.status);
    expect(app.headers.get('Location')).toMatch(/^\/login/);
    expect(await agentSideCounts()).toEqual(before);
    expect(await count('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND action LIKE ?2', w.workspaceId, 'sso.%')).toBe(0);
  });

  it('shows broker errors on the portal page', async () => {
    const w = await makeWorkspace();
    const b = new SsoBrowser(brokerEnv);
    await portalStart(b, w.slug);
    const res = await b.get('/auth/sso/google/callback?relay_error=unknown_site');
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('Sign-in with Google is not set up for this site yet. Get a link by email instead.');
    expect(html).toContain(`action="/w/${w.slug}/portal"`);
    expect(html).not.toContain('Use your password');
  });
});
