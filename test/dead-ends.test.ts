import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { backgroundDeps } from '../src/channels/email';
import { runCron } from '../src/lib/cron';
import { scoped } from '../src/lib/db';
import { createPortalToken, PORTAL_EXPIRED_KEEP_MS, PORTAL_TTL_MS } from '../src/lib/portal';
import { upsertContact } from '../src/lib/tickets';
import { Browser, makeWorkspace } from './helpers';

// Pages a customer or an invited teammate lands on when a link no longer
// works. They must be real pages (styled, localized, with a next step), must
// not reveal anything the link used to open, and must keep their 404 status.

async function count(sql: string, ...p: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...p).first<{ n: number }>())?.n ?? 0;
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

async function portalTokenFor(workspaceId: string, email: string): Promise<{ token: string; contactId: string }> {
  const ws = scoped(env.DB, workspaceId);
  const contact = await upsertContact(ws, { email });
  return { token: await createPortalToken(ws, contact.id), contactId: contact.id };
}

describe('customer-facing dead ends', () => {
  it('sends the holder of an expired portal link to the right help desk for a new one', async () => {
    const w = await makeWorkspace();
    const { token } = await portalTokenFor(w.workspaceId, 'late@example.com');
    const visitor = new Browser();
    expect((await visitor.get(`/p/${token}`)).status).toBe(200);

    await env.DB.prepare('UPDATE portal_tokens SET expires_at = ?1 WHERE workspace_id = ?2').bind(Date.now() - 1000, w.workspaceId).run();
    for (const path of [`/p/${token}`, `/p/${token}/new`, `/p/${token}/t/1`]) {
      const res = await visitor.get(path);
      expect(res.status).toBe(404);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
      const html = await res.text();
      expect(html).toContain('<html');
      expect(html).toContain('/static/app.css');
      expect(html).toContain('This link has expired');
      expect(html).toContain(`href="/w/${w.slug}/portal"`);
      expect(html).toContain(`Workspace ${w.slug}`);
      // Nothing about who the link belonged to.
      expect(html).not.toContain('late@example.com');
    }
    // An expired link still can't post.
    expect((await visitor.post(`/p/${token}/t/1/reply`, { body: 'hello?' })).status).toBe(404);
  });

  it('does not call a working link expired when it is used for something it does not cover', async () => {
    const w = await makeWorkspace();
    const visitor = new Browser();
    const done = await (await visitor.post(`/w/${w.slug}/new`, { email: 'single@example.com', subject: 'One request', body: 'x' })).text();
    const link = /https:\/\/desk\.test(\/p\/[A-Za-z0-9_-]+)/.exec(done)![1]!;
    // A single-request link can't open new requests under that address.
    const res = await visitor.get(`${link}/new`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('This link is not valid');
    expect(html).not.toContain('This link has expired');
    expect(html).not.toContain(`href="/w/${w.slug}/portal"`);
  });

  it('answers in the visitor language', async () => {
    const w = await makeWorkspace();
    const { token } = await portalTokenFor(w.workspaceId, 'spaet@example.com');
    await env.DB.prepare('UPDATE portal_tokens SET expires_at = ?1 WHERE workspace_id = ?2').bind(Date.now() - 1000, w.workspaceId).run();
    const visitor = new Browser();
    const de = await (await visitor.fetch(`/p/${token}`, { headers: { 'Accept-Language': 'de-AT,de;q=0.9' } })).text();
    expect(de).toContain('Dieser Link ist abgelaufen');
    expect(de).toContain('Neuen Link anfordern');
    expect(de).toContain('<html lang="de"');
    const unknown = await (await visitor.fetch('/p/never-issued', { headers: { 'Accept-Language': 'es' } })).text();
    expect(unknown).toContain('Este enlace no es válido');
  });

  it('shows a plain "not valid" page for a link that was never issued', async () => {
    const res = await new Browser().get('/p/not-a-real-token');
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('This link is not valid');
    expect(html).toContain('/static/app.css');
    expect(html).not.toContain('/portal"');
  });

  it('keeps an expired token long enough to be useful, then deletes it', async () => {
    const w = await makeWorkspace();
    await portalTokenFor(w.workspaceId, 'keep@example.com');
    const tokens = () => count('SELECT COUNT(*) AS n FROM portal_tokens WHERE workspace_id = ?1', w.workspaceId);
    const expiry = Date.now() + PORTAL_TTL_MS;
    await runCron(backgroundDeps(env, ctx), expiry + 24 * 3600 * 1000);
    expect(await tokens()).toBe(1);
    await runCron(backgroundDeps(env, ctx), expiry + PORTAL_EXPIRED_KEEP_MS + 24 * 3600 * 1000);
    expect(await tokens()).toBe(0);
  });

  it('gives a way back when a valid link asks for a request it cannot open', async () => {
    const w = await makeWorkspace();
    const { token } = await portalTokenFor(w.workspaceId, 'lost@example.com');
    const res = await new Browser().get(`/p/${token}/t/99999`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('Request not found');
    expect(html).toContain(`href="/p/${token}"`);
  });

  it('renders a page for an unknown help desk, and plain text for missing files', async () => {
    const visitor = new Browser();
    for (const path of ['/w/no-such-desk/new', '/w/no-such-desk/portal']) {
      const res = await visitor.get(path);
      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain('Page not found');
      expect(html).toContain('/static/app.css');
    }
    const logo = await visitor.get('/w/no-such-desk/logo');
    expect(logo.status).toBe(404);
    expect(logo.headers.get('Content-Type')).toContain('text/plain');
  });
});

describe('invites', () => {
  async function invite(w: Awaited<ReturnType<typeof makeWorkspace>>, email: string): Promise<string> {
    const page = await (await w.browser.post('/settings/team/invite', { email, role: 'agent' })).text();
    return /\/invite\/([A-Za-z0-9_-]+)/.exec(page)![1]!;
  }

  it('shows a page with a next step for an unusable invite', async () => {
    const res = await new Browser().get('/invite/not-a-real-invite');
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('/static/app.css');
    expect(html).toContain('This invite link is invalid or has expired');
    expect(html).toContain('href="/login"');
  });

  it('accepts an invite once, even when submitted twice at the same moment', async () => {
    const w = await makeWorkspace();
    const email = `twice-${w.slug}@example.com`;
    const token = await invite(w, email);
    const a = new Browser();
    const b = new Browser();
    await Promise.all([a.get('/login'), b.get('/login')]);
    const fields = { name: 'Twice', password: 'a long password 1' };
    const results = await Promise.all([a.post(`/invite/${token}`, fields), b.post(`/invite/${token}`, fields)]);
    // One joins; the other is told the invite is used up, not shown a server error.
    expect(results.map((r) => r.status).sort()).toEqual([303, 404]);
    expect(await count('SELECT COUNT(*) AS n FROM users WHERE workspace_id = ?1 AND email = ?2', w.workspaceId, email)).toBe(1);
    expect((await new Browser().get(`/invite/${token}`)).status).toBe(404);
  });

  it('ends the session the browser already had when an invite is accepted', async () => {
    const w = await makeWorkspace();
    const other = await makeWorkspace();
    const token = await invite(w, `switch-${w.slug}@example.com`);
    const sessions = () => count('SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?1', other.workspaceId);
    expect(await sessions()).toBe(1);
    // The owner of another workspace accepts the invite in the same browser.
    const res = await other.browser.post(`/invite/${token}`, { name: 'Switcher', password: 'a long password 1' });
    expect(res.status).toBe(303);
    expect(await sessions()).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?1', w.workspaceId)).toBe(2);
  });
});
