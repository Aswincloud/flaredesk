import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

async function lastMailTo(workspaceId: string, to: string): Promise<string> {
  const row = await env.DB.prepare('SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2 ORDER BY created_at DESC LIMIT 1')
    .bind(workspaceId, to)
    .first<{ body_text: string }>();
  return row?.body_text ?? '';
}

describe('password reset', () => {
  it('emails a one-time link that sets a new password and signs out other sessions', async () => {
    const w = await makeWorkspace();
    const anon = new Browser();
    const res = await anon.post('/forgot', { email: w.email });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('If an account exists');

    const mail = await lastMailTo(w.workspaceId, w.email);
    const link = /https?:\/\/[^\s]+\/reset\/([A-Za-z0-9_-]+)/.exec(mail);
    expect(link).not.toBeNull();
    const token = link![1]!;

    expect((await anon.get(`/reset/${token}`)).status).toBe(200);
    const short = await anon.post(`/reset/${token}`, { password: 'short' });
    expect(short.status).toBe(400);

    const ok = await anon.post(`/reset/${token}`, { password: 'a brand new password' });
    expect(ok.status).toBe(303);
    expect((await anon.get('/tickets')).status).toBe(200);

    // The owner's earlier session is gone.
    expect((await w.browser.get('/tickets')).status).toBe(303);
    // The link works once.
    expect((await new Browser().post(`/reset/${token}`, { password: 'another new password' })).status).toBe(404);

    const login = await new Browser().post('/login', { email: w.email, password: 'a brand new password' });
    expect(login.status).toBe(303);
    const oldLogin = await new Browser().post('/login', { email: w.email, password: w.password });
    expect(oldLogin.status).toBe(401);
  });

  it('does not reveal whether an account exists', async () => {
    const res = await new Browser().post('/forgot', { email: 'nobody-here@example.com' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('If an account exists');
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE to_addr = 'nobody-here@example.com'").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it('rejects bogus and expired tokens', async () => {
    expect((await new Browser().get('/reset/not-a-real-token-xxxxxxxxxxxx')).status).toBe(404);
    const w = await makeWorkspace();
    await new Browser().post('/forgot', { email: w.email });
    const token = /\/reset\/([A-Za-z0-9_-]+)/.exec(await lastMailTo(w.workspaceId, w.email))![1]!;
    await env.DB.prepare('UPDATE password_resets SET expires_at = 1 WHERE workspace_id = ?1').bind(w.workspaceId).run();
    expect((await new Browser().get(`/reset/${token}`)).status).toBe(404);
  });
});

describe('account page', () => {
  it('changes name and password, revoking other sessions', async () => {
    const w = await makeWorkspace();
    const second = new Browser();
    expect((await second.post('/login', { email: w.email, password: w.password })).status).toBe(303);

    const page = await (await w.browser.get('/account')).text();
    expect(page).toContain('signed in on 2 devices');

    expect((await w.browser.post('/account', { name: 'Renamed Owner' })).status).toBe(303);
    expect(await (await w.browser.get('/account')).text()).toContain('Renamed Owner');

    const wrong = await w.browser.post('/account/password', { current: 'nope', password: 'a different password' });
    expect(wrong.status).toBe(400);
    const ok = await w.browser.post('/account/password', { current: w.password, password: 'a different password' });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('Password changed');
    expect((await w.browser.get('/tickets')).status).toBe(200);
    expect((await second.get('/tickets')).status).toBe(303);
  });

  it('rotates the session on login', async () => {
    const w = await makeWorkspace();
    const before = w.browser.cookies.get('fd_session');
    expect((await w.browser.post('/login', { email: w.email, password: w.password })).status).toBe(303);
    expect(w.browser.cookies.get('fd_session')).not.toBe(before);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });
});

describe('audit log viewer', () => {
  it('lists workspace entries only, filterable by action', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/settings/team/invite', { email: 'teammate@example.com', role: 'agent' });
    await b.browser.post('/settings/team/invite', { email: 'other-ws-secret@example.com', role: 'agent' });

    const html = await (await a.browser.get('/settings/audit')).text();
    expect(html).toContain('team.invite');
    expect(html).toContain('teammate@example.com');
    expect(html).not.toContain('other-ws-secret@example.com');

    const filtered = await (await a.browser.get('/settings/audit?q=webhook')).text();
    expect(filtered).toContain('No audit entries match');
  });
});
