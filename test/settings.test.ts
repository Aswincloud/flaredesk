import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { BASE, Browser, makeWorkspace } from './helpers';

async function rows<T>(sql: string, ...p: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...p).all<T>()).results;
}

describe('tag management', () => {
  it('renames, merges and deletes tags', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 't@example.com', subject: 'One', body: 'x', priority: 'normal', tags: 'bilin, urgent' });
    await w.browser.post('/tickets/new', { email: 't@example.com', subject: 'Two', body: 'x', priority: 'normal', tags: 'billing' });
    expect(await (await w.browser.get('/settings/tags')).text()).toContain('bilin');
    await w.browser.post('/settings/tags', { tag: 'bilin', to: 'Billing' }); // typo merged into existing
    await w.browser.post('/settings/tags', { tag: 'urgent', action: 'delete' });
    const rows = await env.DB.prepare('SELECT tag, COUNT(*) AS n FROM ticket_tags WHERE workspace_id = ?1 GROUP BY tag').bind(w.workspaceId).all<{ tag: string; n: number }>();
    expect(rows.results).toEqual([{ tag: 'billing', n: 2 }]);
    const other = await makeWorkspace();
    expect((await other.browser.post('/settings/tags', { tag: 'billing', action: 'delete' })).status).toBe(404);
  });
});

describe('settings', () => {
  it('updates workspace settings with validation', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.get('/settings')).status).toBe(200);
    const bad = await w.browser.post('/settings', { name: 'X', slug: 'Bad Slug!', auto_close_days: '3' });
    expect(bad.status).toBe(400);
    const ok = await w.browser.post('/settings', { name: 'Renamed', slug: w.slug, auto_close_days: '7', auto_ack: '1' });
    expect(ok.status).toBe(303);
    const ws = (await rows<{ name: string; auto_close_days: number; ai_triage: number; auto_ack: number }>('SELECT * FROM workspaces WHERE id = ?1', w.workspaceId))[0]!;
    expect(ws).toMatchObject({ name: 'Renamed', auto_close_days: 7, ai_triage: 0, auto_ack: 1 });
  });

  it('invites an agent who can join, and agents cannot open settings', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/settings/team/invite', { email: 'newbie@example.com', role: 'agent' });
    const html = await res.text();
    const link = /https:\/\/desk\.test(\/invite\/[A-Za-z0-9_-]+)/.exec(html)![1]!;
    const newbie = new Browser();
    expect((await newbie.get(link)).status).toBe(200);
    const join = await newbie.post(link, { name: 'Newbie', password: 'a-very-long-password' });
    expect(join.status).toBe(303);
    expect((await newbie.get('/tickets')).status).toBe(200);
    expect((await newbie.get('/settings')).status).toBe(403);
    expect((await newbie.post('/settings', { name: 'pwned', slug: w.slug })).status).toBe(403);
    // Invite links work once.
    expect((await new Browser().get(link)).status).toBe(404);

    const member = (await rows<{ id: string }>("SELECT id FROM users WHERE workspace_id = ?1 AND email = 'newbie@example.com'", w.workspaceId))[0]!;
    expect((await w.browser.post(`/settings/team/${member.id}/role`, { role: 'admin' })).status).toBe(303);
    expect((await newbie.get('/settings')).status).toBe(200);
    expect((await w.browser.post(`/settings/team/${member.id}/remove`)).status).toBe(303);
    expect((await newbie.get('/tickets')).status).toBe(303);
    // The owner can't be removed.
    expect((await w.browser.post(`/settings/team/${w.userId}/remove`)).status).toBe(404);
  });

  it('edits SLA targets', async () => {
    const w = await makeWorkspace();
    const fields: Record<string, string> = {};
    for (const p of ['low', 'normal', 'high', 'urgent']) {
      fields[`fr_${p}`] = '15';
      fields[`res_${p}`] = '90';
    }
    expect((await w.browser.post('/settings/sla', fields)).status).toBe(303);
    const r = await rows<{ first_response_minutes: number }>('SELECT * FROM sla_policies WHERE workspace_id = ?1', w.workspaceId);
    expect(r.every((x) => x.first_response_minutes === 15)).toBe(true);
    expect((await w.browser.post('/settings/sla', { ...fields, fr_low: '-5' })).status).toBe(400);
  });

  it('suggests Europe/Rome as a business hours time zone', async () => {
    const w = await makeWorkspace();
    expect(await (await w.browser.get('/settings/sla')).text()).toContain('<option value="Europe/Rome"');
  });

  it('creates and revokes API keys from the UI', async () => {
    const w = await makeWorkspace();
    const html = await (await w.browser.post('/settings/api-keys', { name: 'CI' })).text();
    const key = /(fdk_[A-Za-z0-9]{8}_[A-Za-z0-9_-]+)/.exec(html)![1]!;
    const ok = await exports.default.fetch(new Request(BASE + '/api/v1/tickets', { headers: { Authorization: `Bearer ${key}` } }));
    expect(ok.status).toBe(200);
    const id = (await rows<{ id: string }>('SELECT id FROM api_keys WHERE workspace_id = ?1', w.workspaceId))[0]!.id;
    await w.browser.post(`/settings/api-keys/${id}/revoke`);
    const no = await exports.default.fetch(new Request(BASE + '/api/v1/tickets', { headers: { Authorization: `Bearer ${key}` } }));
    expect(no.status).toBe(401);
    // The full key is never shown again.
    expect(await (await w.browser.get('/settings/api-keys')).text()).not.toContain(key);
  });

  it('manages webhooks (https only) and shows the outbox', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/webhooks', { url: 'http://insecure.example.com', events: 'ticket.created' })).status).toBe(400);
    const res = await w.browser.post('/settings/webhooks', { url: 'https://hooks.example.com/in', events: 'ticket.created' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('whsec_');
    const hooks = await rows<{ id: string; events: string }>('SELECT * FROM webhooks WHERE workspace_id = ?1', w.workspaceId);
    expect(hooks[0]!.events).toBe('ticket.created');
    await w.browser.post(`/settings/webhooks/${hooks[0]!.id}/toggle`);
    expect((await rows<{ active: number }>('SELECT active FROM webhooks WHERE workspace_id = ?1', w.workspaceId))[0]!.active).toBe(0);

    await w.browser.post('/tickets/new', { email: 'pat@example.com', subject: 'Outbox check', body: 'b', priority: 'normal' });
    const n = (await rows<{ number: number }>("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Outbox check'", w.workspaceId))[0]!.number;
    await w.browser.post(`/tickets/${n}/messages`, { kind: 'reply', body: 'Hello Pat' });
    const outbox = await (await w.browser.get('/settings/outbox')).text();
    expect(outbox).toContain('pat@example.com');
    const id = (await rows<{ id: string }>("SELECT id FROM outbox WHERE workspace_id = ?1 AND to_addr = 'pat@example.com'", w.workspaceId))[0]!.id;
    expect(await (await w.browser.get(`/settings/outbox/${id}`)).text()).toContain('Hello Pat');
  });

  it('configures email addresses and the Chatwoot token; workspaces stay isolated', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    expect((await a.browser.post('/settings/email', { email_from: 'help@acme.example', inbound_address: 'in@acme.example' })).status).toBe(200);
    expect((await b.browser.post('/settings/email', { email_from: '', inbound_address: 'in@acme.example' })).status).toBe(400);
    const html = await (await a.browser.post('/settings/chatwoot', { chatwoot_base_url: 'https://chat.example.com', regenerate: '1' })).text();
    expect(html).toMatch(/\/integrations\/chatwoot\/cw_/);
    // B can't read A's outbox entries or revoke A's things by id.
    await a.browser.post('/tickets/new', { email: 'q@example.com', subject: 'A mail', body: 'b', priority: 'normal' });
    const n = (await rows<{ number: number }>("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'A mail'", a.workspaceId))[0]!.number;
    await a.browser.post(`/tickets/${n}/messages`, { kind: 'reply', body: 'secret reply' });
    const id = (await rows<{ id: string }>("SELECT id FROM outbox WHERE workspace_id = ?1 AND to_addr = 'q@example.com'", a.workspaceId))[0]!.id;
    expect((await b.browser.get(`/settings/outbox/${id}`)).status).toBe(404);
  });
});
