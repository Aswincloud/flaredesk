import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { renderMacro } from '../src/lib/macros';
import { inviteAgent, makeWorkspace } from './helpers';

const ctx = {
  ticket: { number: 42, subject: 'Broken thing', status: 'on_hold' as const },
  contact: { name: 'Carol Customer', email: 'carol@example.com' },
  agent: { name: 'Ada Agent' },
  workspace: { name: 'Acme' },
};

describe('macro placeholders', () => {
  it('fills known placeholders and leaves unknown ones visible', () => {
    const out = renderMacro('Hi {{requester.first_name}}, re #{{ ticket.number }} ({{ticket.status}}). {{oops}} — {{agent.first_name}} @ {{workspace.name}}', ctx);
    expect(out).toBe('Hi Carol, re #42 (on hold). {{oops}} — Ada @ Acme');
  });

  it('falls back when the requester has no name', () => {
    const out = renderMacro('Hi {{requester.first_name}} / {{requester.name}}', { ...ctx, contact: { name: null, email: 'x@example.com' } });
    expect(out).toBe('Hi there / x@example.com');
  });
});

describe('macros', () => {
  it('admins manage macros; agents use them on tickets', async () => {
    const w = await makeWorkspace();
    const create = await w.browser.post('/settings/macros', { name: 'Thanks', body: 'Hi {{requester.first_name}}, fixed in #{{ticket.number}}.', set_status: 'solved' });
    expect(create.status).toBe(303);
    const bad = await w.browser.post('/settings/macros', { name: '', body: 'x' });
    expect(bad.status).toBe(400);

    const id = (await env.DB.prepare('SELECT id FROM macros WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>())!.id;
    const t = await w.browser.post('/tickets/new', { email: 'carol@example.com', name: 'Carol Customer', subject: 'Help', body: 'please', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();

    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('Insert macro');
    expect(page).toContain('>Thanks</option>');
    // Typing / in the composer offers the same macros.
    expect(page).toContain('/ = macro');

    const agent = await inviteAgent(w, 'macro-agent@example.com');
    expect((await agent.get('/settings/macros')).status).toBe(403);
    const res = await agent.get(`/tickets/${n}/macros/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: `Hi Carol, fixed in #${n}.`, status: 'solved', note: false, tags: [], assign: false });
    const used = await env.DB.prepare('SELECT usage_count FROM macros WHERE id = ?1').bind(id).first<{ usage_count: number }>();
    expect(used!.usage_count).toBe(1);

    // Edit and delete.
    expect((await w.browser.post('/settings/macros', { id, name: 'Thanks v2', body: 'Bye' })).status).toBe(303);
    expect(await (await w.browser.get('/settings/macros')).text()).toContain('Thanks v2');
    expect((await w.browser.post(`/settings/macros/${id}/delete`)).status).toBe(303);
    expect((await agent.get(`/tickets/${n}/macros/${id}`)).status).toBe(404);
  });

  it('is isolated per workspace', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/settings/macros', { name: 'Secret macro', body: 'internal text' });
    const id = (await env.DB.prepare('SELECT id FROM macros WHERE workspace_id = ?1').bind(a.workspaceId).first<{ id: string }>())!.id;
    const t = await b.browser.post('/tickets/new', { email: 'x@example.com', subject: 'B ticket', body: 'b', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    expect((await b.browser.get(`/tickets/${n}/macros/${id}`)).status).toBe(404);
    expect((await b.browser.post('/settings/macros', { id, name: 'Hijack', body: 'x' })).status).toBe(404);
    expect((await b.browser.post(`/settings/macros/${id}/delete`)).status).toBe(404);
    expect(await (await b.browser.get('/settings/macros')).text()).not.toContain('Secret macro');
  });

  it('can tag the ticket and assign it to the agent when sent', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/macros', { name: 'Refund', body: 'Refund issued.', add_tags: 'Refund, billing', assign_self: '1' })).status).toBe(303);
    const id = (await env.DB.prepare("SELECT id, add_tags, assign_self FROM macros WHERE workspace_id = ?1").bind(w.workspaceId).first<{ id: string; add_tags: string; assign_self: number }>())!;
    expect(id).toMatchObject({ add_tags: 'refund, billing', assign_self: 1 });
    await w.browser.post('/tickets/new', { email: 'r@example.com', subject: 'Money back', body: 'x', priority: 'normal', tags: 'vip' });
    const m = await (await w.browser.fetch(`/tickets/1/macros/${id.id}`, { headers: { Accept: 'application/json' } })).json<{ tags: string[]; assign: boolean }>();
    expect(m).toMatchObject({ tags: ['refund', 'billing'], assign: true });
    expect((await w.browser.post('/tickets/1/messages', { body: 'Refund issued.', kind: 'reply', macro_tags: 'refund,billing', macro_assign: '1' })).status).toBe(303);
    const t = (await env.DB.prepare('SELECT assignee_id FROM tickets WHERE workspace_id = ?1 AND number = 1').bind(w.workspaceId).first<{ assignee_id: string }>())!;
    expect(t.assignee_id).toBe(w.userId);
    const tags = await env.DB.prepare('SELECT tag FROM ticket_tags WHERE workspace_id = ?1 ORDER BY tag').bind(w.workspaceId).all<{ tag: string }>();
    expect(tags.results.map((r) => r.tag)).toEqual(['billing', 'refund', 'vip']);
  });

  it('keeps tags and self-assignment in the edit form', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/macros', { name: 'Refund', body: 'Refund issued.', add_tags: 'refund', assign_self: '1' });
    const id = (await env.DB.prepare('SELECT id FROM macros WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>())!.id;
    const form = await (await w.browser.get(`/settings/macros?edit=${id}`)).text();
    // Saving the edit form unchanged must not silently drop them.
    expect(form).toContain('name="add_tags" maxlength="200" value="refund"');
    expect(form).toMatch(/name="assign_self" value="1" checked/);
  });
});
