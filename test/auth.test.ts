import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace, uniq } from './helpers';

describe('setup', () => {
  it('shows setup on a fresh install, then locks it', async () => {
    // This file's storage starts empty, so the first visit must go to setup.
    const b = new Browser();
    const first = await b.get('/');
    expect(first.headers.get('Location')).toBe('/setup');
    const page = await b.get('/setup');
    expect(await page.text()).toContain('Create workspace');

    const res = await b.post('/setup', {
      workspace: 'Acme Support',
      slug: '',
      name: 'Ada Owner',
      email: 'ada@example.com',
      password: 'a-long-password',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/settings/start');
    const ws = await env.DB.prepare("SELECT slug FROM workspaces WHERE slug = 'acme-support'").first();
    expect(ws).not.toBeNull();
    const sessionCookie = res.headers.getSetCookie().find((c) => c.startsWith('fd_session='))!;
    expect(sessionCookie).toMatch(/HttpOnly/i);
    expect(sessionCookie).toMatch(/Secure/i);
    expect(sessionCookie).toMatch(/SameSite=Lax/i);

    expect((await b.get('/tickets')).status).toBe(200);

    const again = await new Browser().post('/setup', { workspace: 'Evil', name: 'x', email: 'x@example.com', password: 'xxxxxxxxxxxx' });
    expect(again.status).toBe(403);
    expect((await new Browser().get('/setup')).headers.get('Location')).toBe('/login');
  });
});

describe('login', () => {
  it('logs in, rejects bad passwords and logs out', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.get('/tickets')).status).toBe(200);

    const bad = await new Browser().post('/login', { email: w.email, password: 'nope-nope-nope' });
    expect(bad.status).toBe(401);

    const out = await w.browser.post('/logout');
    expect(out.status).toBe(303);
    expect((await w.browser.get('/tickets')).status).toBe(303);
  });

  it('requires a CSRF token on POST', async () => {
    const w = await makeWorkspace();
    const b = new Browser();
    await b.get('/login');
    const noToken = await b.post('/login', { email: w.email, password: w.password }, { csrf: false });
    expect(noToken.status).toBe(403);
    const wrong = await b.post('/login', { email: w.email, password: w.password }, { csrf: 'forged' });
    expect(wrong.status).toBe(403);
    const crossOrigin = await b.fetch('/logout', { method: 'POST', headers: { Origin: 'https://evil.example', 'X-CSRF-Token': b.csrf } });
    expect(crossOrigin.status).toBe(403);
  });

  it('rate limits repeated failed logins', async () => {
    const email = `${uniq('rl')}@example.com`;
    const b = new Browser();
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = (await b.post('/login', { email, password: 'wrong-password' })).status;
    }
    expect(last).toBe(429);
  });

  it('redirects anonymous users away from the app', async () => {
    const res = await new Browser().get('/tickets');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/login');
  });
});
