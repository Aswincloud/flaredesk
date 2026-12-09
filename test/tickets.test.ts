import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { makeWorkspace, type TestWorkspace } from './helpers';

async function newTicket(w: TestWorkspace, fields: Record<string, string> = {}): Promise<number> {
  const res = await w.browser.post('/tickets/new', {
    email: 'carol@example.com',
    name: 'Carol Customer',
    subject: 'Printer is on fire',
    body: 'Please help, smoke everywhere.',
    priority: 'high',
    tags: 'Hardware, urgent stuff',
    ...fields,
  });
  expect(res.status).toBe(303);
  return Number(res.headers.get('Location')!.split('/').pop());
}

describe('tickets UI', () => {
  it('creates, lists, filters and searches tickets', async () => {
    const w = await makeWorkspace();
    const n1 = await newTicket(w);
    const n2 = await newTicket(w, { subject: 'Invoice question', body: 'About 100% of my bill', priority: 'low', tags: 'billing', email: 'dan@example.com' });
    expect(n2).toBe(n1 + 1);

    const list = await (await w.browser.get('/tickets')).text();
    expect(list).toContain('Printer is on fire');
    expect(list).toContain('Invoice question');

    const byTag = await (await w.browser.get('/tickets?tag=billing')).text();
    expect(byTag).toContain('Invoice question');
    expect(byTag).not.toContain('Printer is on fire');

    const byPrio = await (await w.browser.get('/tickets?priority=high')).text();
    expect(byPrio).toContain('Printer is on fire');
    expect(byPrio).not.toContain('Invoice question');

    const search = await (await w.browser.get('/tickets?q=' + encodeURIComponent('100%'))).text();
    expect(search).toContain('Invoice question');
    expect(search).not.toContain('Printer is on fire');

    const byEmail = await (await w.browser.get('/tickets?q=dan%40example.com')).text();
    expect(byEmail).toContain('Invoice question');

    const unassigned = await (await w.browser.get('/tickets?assignee=none')).text();
    expect(unassigned).toContain('Printer is on fire');
    const mine = await (await w.browser.get('/tickets?assignee=me')).text();
    expect(mine).not.toContain('Printer is on fire');

    // Partial for htmx.
    const partial = await w.browser.fetch('/tickets?q=Printer', { headers: { 'HX-Request': 'true', 'HX-Target': 'ticket-list' } });
    const html = await partial.text();
    expect(html.startsWith('<div id="ticket-list"')).toBe(true);
    expect(html).not.toContain('<html');
  });

  it('shows the SLA badge and escapes user content', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w, { subject: '<script>alert(1)</script>', body: '<img src=x onerror=alert(1)>' });
    const list = await (await w.browser.get('/tickets')).text();
    expect(list).toContain('&lt;script&gt;');
    expect(list).not.toContain('<script>alert(1)');
    expect(list).toMatch(/badge sla-due/);
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).not.toContain('<img src=x');
    expect(page).toContain('&lt;img src=x');
  });

  it('replies publicly (emails the requester) and adds internal notes (no email)', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const reply = await w.browser.post(`/tickets/${n}/messages`, { kind: 'reply', body: 'We are on it.', status: 'pending' });
    expect(reply.status).toBe(303);
    const note = await w.browser.post(`/tickets/${n}/messages`, { kind: 'note', body: 'Secret internal note' });
    expect(note.status).toBe(303);

    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('We are on it.');
    expect(page).toContain('Secret internal note');
    expect(page).toContain('Internal note');

    const mails = await env.DB.prepare('SELECT * FROM outbox WHERE workspace_id = ?1 ORDER BY created_at').bind(w.workspaceId).all<{ to_addr: string; subject: string; body_text: string; headers: string }>();
    const toCarol = mails.results.filter((m) => m.to_addr === 'carol@example.com');
    expect(toCarol).toHaveLength(1);
    expect(toCarol[0]!.subject).toBe(`[#${n}] Printer is on fire`);
    expect(toCarol[0]!.body_text).toContain('We are on it.');
    expect(toCarol[0]!.body_text).not.toContain('Secret internal note');
    const headers = JSON.parse(toCarol[0]!.headers) as Record<string, string>;
    expect(headers['Message-ID']).toMatch(/^<.+@.+>$/);
    expect(headers['Reply-To']).toContain(`+${n}@`);

    const t = await env.DB.prepare('SELECT status, first_responded_at FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ status: string; first_responded_at: number }>();
    expect(t!.status).toBe('pending');
    expect(t!.first_responded_at).toBeGreaterThan(0);
  });

  it('updates status, priority, assignee and tags inline, with audit entries', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const res = await w.browser.fetch(`/tickets/${n}/update`, {
      method: 'POST',
      headers: { 'HX-Request': 'true', 'X-CSRF-Token': w.browser.csrf, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'on_hold', priority: 'urgent', assignee: w.userId, tags: 'vip, hardware' }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="ticket-props"');
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('new → on_hold');
    expect(page).toContain('high → urgent');
    expect(page).toContain('+vip');
    const mine = await (await w.browser.get('/tickets?assignee=me')).text();
    expect(mine).toContain('Printer is on fire');

    const bad = await w.browser.post(`/tickets/${n}/update`, { assignee: 'not-a-member' });
    expect(bad.status).toBe(400);
  });

  it('uploads and downloads attachments safely', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const file = new File(['<html><script>alert(1)</script></html>'], 'evil.html', { type: 'text/html' });
    const res = await w.browser.post(`/tickets/${n}/messages`, { kind: 'note', body: 'see file', files: file });
    expect(res.status).toBe(303);
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    const id = /\/attachments\/([0-9a-f-]+)/.exec(page)![1]!;
    const dl = await w.browser.get(`/attachments/${id}`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('Content-Disposition')).toMatch(/^attachment;/);
    expect(dl.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(dl.headers.get('X-Content-Type-Options')).toBe('nosniff');
    // The app-wide CSP must not replace the sandboxing policy for files.
    expect(dl.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(dl.headers.get('X-FD-File')).toBeNull();
    expect(await dl.text()).toContain('alert(1)');
    // No inline preview for anything but raster images.
    expect((await w.browser.get(`/attachments/${id}/preview`)).status).toBe(404);
  });

  it('previews image attachments inline (never SVG)', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const png = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'shot.png', { type: 'image/png' });
    await w.browser.post(`/tickets/${n}/messages`, { kind: 'note', body: 'screenshot', files: png });
    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], 'x.svg', { type: 'image/svg+xml' });
    await w.browser.post(`/tickets/${n}/messages`, { kind: 'note', body: 'vector', files: svg });
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    const previews = [...page.matchAll(/<img src="\/attachments\/([0-9a-f-]+)\/preview"/g)].map((m) => m[1]);
    expect(previews).toHaveLength(1);
    const res = await w.browser.get(`/attachments/${previews[0]}/preview`);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Content-Disposition')).toBe('inline');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    const other = await makeWorkspace();
    expect((await other.browser.get(`/attachments/${previews[0]}/preview`)).status).toBe(404);
  });

  it('isolates workspaces: B cannot see or touch A tickets or attachments', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const n = await newTicket(a, { subject: 'Only for A' });
    await a.browser.post(`/tickets/${n}/messages`, { kind: 'note', body: 'file', files: new File(['secret'], 's.txt', { type: 'text/plain' }) });
    const page = await (await a.browser.get(`/tickets/${n}`)).text();
    const id = /\/attachments\/([0-9a-f-]+)/.exec(page)![1]!;

    // B has its own ticket #n numbering; make sure A's data never shows.
    const bList = await (await b.browser.get('/tickets?status=all')).text();
    expect(bList).not.toContain('Only for A');
    const bView = await b.browser.get(`/tickets/${n}`);
    expect(bView.status).toBe(404);
    expect((await b.browser.get(`/attachments/${id}`)).status).toBe(404);
    const bReply = await b.browser.post(`/tickets/${n}/messages`, { kind: 'reply', body: 'hijack' });
    expect(bReply.status).toBe(404);
    const bUpdate = await b.browser.post(`/tickets/${n}/update`, { status: 'closed' });
    expect(bUpdate.status).toBe(404);
    const still = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(a.workspaceId, n).first<{ status: string }>();
    expect(still!.status).toBe('new');
  });

  it('validates the new ticket form', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/tickets/new', { email: 'not-an-email', subject: 'x', body: 'y' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('valid requester email');
  });
});
