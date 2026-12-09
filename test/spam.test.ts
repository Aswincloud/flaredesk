import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound } from '../src/channels/email';
import { normalizePattern } from '../src/lib/blocklist';
import { Browser, makeWorkspace } from './helpers';

const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };
const mail = (from: string, to: string, subject: string) => `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x.test>\r\n\r\nBuy now\r\n`;

describe('extra inbound addresses', () => {
  it('routes mail for an extra address to its workspace and group', async () => {
    const w = await makeWorkspace();
    const other = await makeWorkspace();
    await w.browser.post('/settings/groups', { name: 'Billing' });
    const g = (await env.DB.prepare("SELECT id FROM groups WHERE workspace_id = ?1 AND name = 'Billing'").bind(w.workspaceId).first<{ id: string }>())!.id;
    const addr = `billing-${w.slug}@corp.test`;
    expect((await w.browser.post('/settings/email/routes', { address: addr, group: g })).status).toBe(200);
    expect((await other.browser.post('/settings/email/routes', { address: addr })).status).toBe(400); // taken
    expect((await other.browser.post('/settings/email/routes', { address: 'x@corp.test', group: g })).status).toBe(400); // not their group

    const r = await handleInbound(deps, { from: 'payer@cust.test', to: addr, raw: mail('payer@cust.test', addr, 'Invoice question') });
    expect(r.action).toBe('created');
    const t = await env.DB.prepare('SELECT group_id FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, r.ticket).first<{ group_id: string }>();
    expect(t!.group_id).toBe(g);

    const id = /\/settings\/email\/routes\/([0-9a-f-]{36})\/delete/.exec(await (await w.browser.get('/settings/email')).text())![1];
    expect((await other.browser.post(`/settings/email/routes/${id}/delete`)).status).toBe(404);
    await w.browser.post(`/settings/email/routes/${id}/delete`);
    expect((await handleInbound(deps, { from: 'payer@cust.test', to: addr, raw: mail('payer@cust.test', addr, 'Again') })).action).toBe('rejected');
  });
});

describe('spam and blocked senders', () => {
  it('normalises patterns', () => {
    expect(normalizePattern(' Spam@Example.NET ')).toBe('spam@example.net');
    expect(normalizePattern('@example.net')).toBe('@example.net');
    expect(normalizePattern('*example.net')).toBe('@example.net');
    expect(normalizePattern('not a thing')).toBeNull();
  });

  it('deletes a ticket as spam and drops further mail from the sender', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const first = await handleInbound(deps, { from: 'promo@spam.test', to, raw: mail('promo@spam.test', to, 'Cheap pills') });
    expect(first.action).toBe('created');
    const res = await w.browser.post(`/tickets/${first.ticket}/spam`, { block: 'domain' });
    expect(res.headers.get('Location')).toBe('/tickets?spam=1');
    expect(await (await w.browser.get('/tickets?spam=1')).text()).toContain('Deleted as spam.');
    const gone = await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(gone!.n).toBe(0);

    const again = await handleInbound(deps, { from: 'other@spam.test', to, raw: mail('other@spam.test', to, 'More pills') });
    expect(again).toEqual({ action: 'ignored', reason: 'blocked sender' });

    // Web form from the blocked domain looks successful but creates nothing.
    const anon = new Browser();
    await anon.get(`/w/${w.slug}/new`);
    const form = await anon.post(`/w/${w.slug}/new`, { name: 'x', email: 'x@spam.test', subject: 'hi', body: 'hi' });
    expect(form.status).toBe(200);
    const still = await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(still!.n).toBe(0);

    // Unblock from settings.
    const page = await (await w.browser.get('/settings/blocked')).text();
    expect(page).toContain('@spam.test');
    const id = /\/settings\/blocked\/([0-9a-f-]{36})\/delete/.exec(page)![1];
    await w.browser.post(`/settings/blocked/${id}/delete`);
    const back = await handleInbound(deps, { from: 'other@spam.test', to, raw: mail('other@spam.test', to, 'Legit now') });
    expect(back.action).toBe('created');
  });

  it('announces deleted tickets with a ticket.deleted webhook', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/webhooks', { url: 'https://hooks.example.com/del', events: 'ticket.deleted' })).status).toBe(200);
    const res = await w.browser.post('/tickets/new', { email: 'junk@junk.test', subject: 'Junk', body: 'x', priority: 'normal' });
    const n = Number(res.headers.get('Location')!.split('/').pop());
    await w.browser.post(`/tickets/${n}/spam`, { block: 'none' });
    const del = await env.DB.prepare("SELECT payload FROM webhook_deliveries WHERE workspace_id = ?1 AND event = 'ticket.deleted'").bind(w.workspaceId).first<{ payload: string }>();
    const data = JSON.parse(del!.payload).data;
    expect(data.reason).toBe('spam');
    expect(data.tickets[0].number).toBe(n);
  });

  it('refuses to block the team and keeps lists per workspace', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    expect((await a.browser.post('/settings/blocked', { pattern: a.email })).status).toBe(400);
    expect((await a.browser.post('/settings/blocked', { pattern: '@bad.test' })).status).toBe(303);
    const to = `${b.slug}@example.com`;
    const r = await handleInbound(deps, { from: 'x@bad.test', to, raw: mail('x@bad.test', to, 'Fine for B') });
    expect(r.action).toBe('created');
    const id = (await env.DB.prepare('SELECT id FROM blocked_senders WHERE workspace_id = ?1').bind(a.workspaceId).first<{ id: string }>())!.id;
    expect((await b.browser.post(`/settings/blocked/${id}/delete`)).status).toBe(404);
  });
});
