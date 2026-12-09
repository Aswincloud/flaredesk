import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { makeWorkspace, type TestWorkspace } from './helpers';

async function upload(w: TestWorkspace, content: string) {
  const fd = new FormData();
  fd.set('_csrf', w.browser.csrf);
  fd.set('file', new File([content], 'export.json', { type: 'application/json' }));
  return w.browser.fetch('/settings/data/import', { method: 'POST', body: fd });
}

describe('workspace export and import', () => {
  it('round-trips tickets, messages, tags, macros and articles without secrets', async () => {
    const a = await makeWorkspace();
    const t = await a.browser.post('/tickets/new', { email: 'move@example.com', name: 'Mover', subject: 'Moving house', body: 'first message', priority: 'high', tags: 'relocation' });
    const n = t.headers.get('Location')!.split('/').pop();
    await a.browser.post(`/tickets/${n}/messages`, { body: 'internal thought', kind: 'note' });
    await a.browser.post('/settings/macros', { name: 'Hello macro', body: 'Hi {{requester.first_name}}' });
    await a.browser.post('/kb/new', { title: 'Moving guide', body: 'Pack **boxes**', published: '1' });
    await a.browser.post('/settings/api-keys', { name: 'secret key' });

    const res = await a.browser.get('/settings/data/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toContain('attachment');
    const text = await res.text();
    expect(text).not.toMatch(/password_hash|pbkdf2|fdk_|token_hash/i);
    const doc = JSON.parse(text);
    expect(doc.format).toBe('flaredesk-export');
    expect(doc.tickets[0].messages.map((m: { body: string }) => m.body)).toEqual(['first message', 'internal thought']);

    const b = await makeWorkspace();
    await b.browser.post('/tickets/new', { email: 'existing@example.com', subject: 'Existing', body: 'x', priority: 'normal' });
    const imp = await upload(b, text);
    expect(imp.status).toBe(200);
    expect(await imp.text()).toContain('Imported 1 tickets (2 messages), 1 new contacts, 1 macros and 1');

    const rows = await env.DB.prepare('SELECT number, subject, priority FROM tickets WHERE workspace_id = ?1 ORDER BY number').bind(b.workspaceId).all();
    expect(rows.results).toEqual([
      { number: 1, subject: 'Existing', priority: 'normal' },
      { number: 2, subject: 'Moving house', priority: 'high' },
    ]);
    const page = await (await b.browser.get('/tickets/2')).text();
    expect(page).toContain('internal thought');
    expect(page).toContain('Internal note');
    expect(await (await b.browser.get('/tickets?tag=relocation')).text()).toContain('Moving house');
    expect(await (await b.browser.get('/settings/macros')).text()).toContain('Hello macro');
    expect(await (await b.browser.get('/kb')).text()).toContain('Moving guide');
    // Imported bodies are searchable (FTS triggers ran).
    expect(await (await b.browser.get('/tickets?status=all&q=thought')).text()).toContain('Moving house');
  });

  it('carries custom fields, their values and groups', async () => {
    const a = await makeWorkspace();
    await a.browser.post('/settings/fields', { label: 'Plan', type: 'select', options: 'Free, Pro' });
    await a.browser.post('/settings/groups', { name: 'Tier 2' });
    const plan = (await env.DB.prepare("SELECT id FROM custom_fields WHERE workspace_id = ?1 AND key = 'plan'").bind(a.workspaceId).first<{ id: string }>())!.id;
    const group = (await env.DB.prepare("SELECT id FROM groups WHERE workspace_id = ?1 AND name = 'Tier 2'").bind(a.workspaceId).first<{ id: string }>())!.id;
    await a.browser.post('/tickets/new', { email: 'p@example.com', subject: 'Pro user', body: 'x', priority: 'normal', group, [`field_${plan}`]: 'Pro' });
    await a.browser.post('/tickets/1/time', { duration: '25m', note: 'setup' });
    const doc = await (await a.browser.get('/settings/data/export')).text();
    expect(JSON.parse(doc).tickets[0].fields).toEqual({ plan: 'Pro' });
    expect(JSON.parse(doc).tickets[0].time).toMatchObject([{ minutes: 25, note: 'setup' }]);

    const b = await makeWorkspace();
    expect((await upload(b, doc)).status).toBe(200);
    const row = await env.DB.prepare(
      `SELECT g.name AS grp, v.value AS plan FROM tickets t
       JOIN groups g ON g.id = t.group_id
       JOIN ticket_field_values v ON v.ticket_id = t.id
       JOIN custom_fields f ON f.id = v.field_id AND f.key = 'plan'
       WHERE t.workspace_id = ?1`,
    )
      .bind(b.workspaceId)
      .first();
    expect(row).toEqual({ grp: 'Tier 2', plan: 'Pro' });
    // Time follows agents by email; workspace b's owner is a different person, so it is skipped.
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE workspace_id = ?1').bind(b.workspaceId).first('n')).toBe(0);
    const own = JSON.parse(doc);
    own.tickets[0].time[0].agent_email = (await env.DB.prepare('SELECT email FROM users WHERE workspace_id = ?1').bind(b.workspaceId).first<{ email: string }>())!.email;
    expect((await upload(b, JSON.stringify(own))).status).toBe(200);
    expect(await env.DB.prepare('SELECT SUM(minutes) AS n FROM time_entries WHERE workspace_id = ?1').bind(b.workspaceId).first('n')).toBe(25);
  });

  it('parses CSV with quotes, commas and newlines', async () => {
    const { parseCsv } = await import('../src/lib/csv');
    expect(parseCsv('a,b\r\n"x, y","line1\nline2 ""q"""\n\n3,4')).toEqual([
      ['a', 'b'],
      ['x, y', 'line1\nline2 "q"'],
      ['3', '4'],
    ]);
  });

  it('imports tickets from a CSV export of another helpdesk', async () => {
    const w = await makeWorkspace();
    const csv =
      'Subject,Email,Customer Name,Status,Priority,Tags,Created,Description\n' +
      'Login broken,amy@old.test,Amy,Resolved,high,"login, web",2026-01-02T10:00:00Z,"Cannot log in, help"\n' +
      'Invoice,bo@old.test,,open,,billing,,Where is it?\n';
    const fd = new FormData();
    fd.set('_csrf', w.browser.csrf);
    fd.set('file', new File([csv], 'zendesk.csv', { type: 'text/csv' }));
    const res = await w.browser.fetch('/settings/data/import', { method: 'POST', body: fd });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Imported 2 tickets');
    const t = await env.DB.prepare(
      "SELECT t.status, t.priority, c.name, t.created_at FROM tickets t JOIN contacts c ON c.id = t.contact_id WHERE t.workspace_id = ?1 AND t.subject = 'Login broken'",
    )
      .bind(w.workspaceId)
      .first<{ status: string; priority: string; name: string; created_at: number }>();
    expect(t).toMatchObject({ status: 'solved', priority: 'high', name: 'Amy', created_at: Date.parse('2026-01-02T10:00:00Z') });
    expect(await (await w.browser.get('/tickets?status=all&q=tag%3Alogin')).text()).toContain('Login broken');
    const bad = new FormData();
    bad.set('_csrf', w.browser.csrf);
    bad.set('file', new File(['foo,bar\n1,2'], 'x.csv', { type: 'text/csv' }));
    expect((await w.browser.fetch('/settings/data/import', { method: 'POST', body: bad })).status).toBe(400);
  });

  it('rejects files that are not flaredesk exports', async () => {
    const w = await makeWorkspace();
    expect((await upload(w, 'not json')).status).toBe(400);
    const wrong = await upload(w, JSON.stringify({ format: 'other' }));
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain('Not a flaredesk-export v1 file');
  });

  it('escapes imported content like any other message', async () => {
    const w = await makeWorkspace();
    const doc = {
      format: 'flaredesk-export',
      version: 1,
      tickets: [{ subject: '<img src=x onerror=alert(1)>', status: 'bogus', messages: [{ author_type: 'contact', body: '<script>alert(1)</script>' }] }],
    };
    expect((await upload(w, JSON.stringify(doc))).status).toBe(200);
    const page = await (await w.browser.get('/tickets/1')).text();
    expect(page).not.toContain('<script>alert(1)');
    expect(page).not.toContain('<img src=x');
    const t = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ status: string }>();
    expect(t!.status).toBe('open');
  });
});
