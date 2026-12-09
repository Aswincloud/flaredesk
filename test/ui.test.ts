import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

describe('UI polish', () => {
  it('sends strict security headers', async () => {
    const res = await new Browser().get('/login');
    const csp = res.headers.get('Content-Security-Policy')!;
    for (const d of ["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'"]) expect(csp).toContain(d);
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Permissions-Policy')).toContain('camera=()');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it('renders a friendly 404 page inside the layout', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.get('/no/such/page');
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('Page not found');
    expect(html).toContain('Back to tickets');
    expect(html).toContain('class="topbar"');

    const missing = await w.browser.get('/tickets/999999');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('Page not found');
  });

  it('answers API callers with JSON and anonymous 404s without the app chrome', async () => {
    const anon = new Browser();
    // Authentication runs before routing, so anonymous callers learn nothing about paths.
    const api = await anon.get('/api/v1/nope');
    expect(api.status).toBe(401);
    expect(api.headers.get('Content-Type')).toContain('application/json');

    const page = await anon.get('/definitely-missing');
    expect(page.status).toBe(404);
    const html = await page.text();
    expect(html).toContain('Go to start page');
    expect(html).not.toContain('shortcut-help');
  });

  it('shows first-response and resolution times on the ticket', async () => {
    const w = await makeWorkspace();
    const created = await w.browser.post('/tickets/new', { email: 't@example.com', subject: 'Timed', body: 'x', priority: 'normal' });
    const n = created.headers.get('Location')!.split('/').pop();
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).not.toContain('First response</dt>');
    const t0 = Date.now() - (2 * 3600 + 5 * 60) * 1000;
    await env.DB.prepare('UPDATE tickets SET created_at = ?2 WHERE workspace_id = ?1 AND number = ?3').bind(w.workspaceId, t0, n).run();
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Answer', kind: 'reply', then: 'solved' });
    const html = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(html).toMatch(/First response<\/dt><dd>2h [45]m<\/dd>/);
    expect(html).toContain('Resolved in</dt>');
  });

  it('sends and solves in one step', async () => {
    const w = await makeWorkspace();
    const created = await w.browser.post('/tickets/new', { email: 's@example.com', subject: 'Solve me', body: 'x', priority: 'normal' });
    const n = created.headers.get('Location')!.split('/').pop();
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('id="send-solve"');
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Done!', kind: 'reply', then: 'solved' });
    const t = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ status: string }>();
    expect(t!.status).toBe('solved');
  });

  it('confirms inline ticket updates with a toast trigger', async () => {
    const w = await makeWorkspace();
    const created = await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Toast me', body: 'hello', priority: 'normal' });
    const n = created.headers.get('Location')!.split('/').pop();
    const fd = new FormData();
    fd.set('priority', 'high');
    const res = await w.browser.fetch(`/tickets/${n}/update`, { method: 'POST', body: fd, headers: { 'HX-Request': 'true', 'X-CSRF-Token': w.browser.csrf } });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers.get('HX-Trigger')!)).toEqual({ toast: 'Saved' });
  });

  it('includes the keyboard shortcut help and the user avatar for agents', async () => {
    const w = await makeWorkspace();
    const html = await (await w.browser.get('/tickets')).text();
    expect(html).toContain('id="shortcut-help"');
    expect(html).toContain('class="avatar ');
    expect(html).toContain('id="toasts"');
    expect(html).toContain('rel="manifest"');
  });

  it('previews the latest message and flags tickets waiting on us', async () => {
    const w = await makeWorkspace();
    const anon = new Browser();
    await anon.get(`/w/${w.slug}/new`);
    await anon.post(`/w/${w.slug}/new`, { name: 'Cus', email: 'cus@example.com', subject: 'Preview me', body: 'The   widget\nis broken' });
    let list = await (await w.browser.get('/tickets')).text();
    expect(list).toContain('The widget is broken');
    expect(list).toContain('awaiting-dot');
    const n = /href="\/tickets\/(\d+)">Preview me/.exec(list)![1];
    await w.browser.post(`/tickets/${n}/messages`, { body: 'We are on it', kind: 'reply' });
    list = await (await w.browser.get('/tickets')).text();
    expect(list).toContain('We are on it');
    expect(list).not.toContain('awaiting-dot');
  });
});

describe('app shell', () => {
  it('serves queue counts for the sidebar, to signed-in agents only', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'c@example.com', subject: 'Count me', body: 'x', priority: 'normal' });
    const res = await w.browser.fetch('/tickets/counts', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ active: 1, unassigned: 1, overdue: 0 });
    expect((await new Browser().get('/tickets/counts')).status).not.toBe(200);
  });

  it('renders the sidebar navigation with the current page marked', async () => {
    const w = await makeWorkspace();
    const html = await (await w.browser.get('/tickets?assignee=me')).text();
    expect(html).toContain('id="sidebar"');
    expect(html).toMatch(/href="\/tickets\?assignee=me" class="active" aria-current="page"/);
    expect(html).toContain('data-count="mine"');
    expect(html).toContain('data-palette-open');
  });
});

describe('reliability', () => {
  it('rejects over-long input with a clear message instead of truncating silently', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'x'.repeat(251), body: 'hello', priority: 'normal' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Subject must be at most 250 characters');
  });

  it('has indexes for the ticket list filters', async () => {
    const rows = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tickets'").all<{ name: string }>();
    const names = rows.results.map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(['tickets_ws_assignee', 'tickets_ws_updated', 'tickets_ws_priority']));
  });
});
