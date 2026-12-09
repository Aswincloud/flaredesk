import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApiKey } from '../src/lib/apikeys';
import { scoped } from '../src/lib/db';
import { BASE, Browser, makeWorkspace, type TestWorkspace } from './helpers';

const fieldId = async (w: TestWorkspace, key: string) =>
  (await env.DB.prepare('SELECT id FROM custom_fields WHERE workspace_id = ?1 AND key = ?2').bind(w.workspaceId, key).first<{ id: string }>())!.id;

async function api(key: string, method: string, path: string, body?: unknown) {
  const res = await exports.default.fetch(
    new Request(BASE + path, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }),
  );
  return { status: res.status, json: (await res.json()) as any };
}

describe('custom fields', () => {
  it('are defined by admins and edited on tickets with validation', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/fields', { label: 'Order number', type: 'number' })).status).toBe(303);
    expect((await w.browser.post('/settings/fields', { label: 'Plan', type: 'select', options: 'Free, Pro, Pro', public: '1' })).status).toBe(303);
    expect((await w.browser.post('/settings/fields', { label: 'Bad', type: 'select', options: 'Only' })).status).toBe(400);
    const order = await fieldId(w, 'order_number');
    const plan = await fieldId(w, 'plan');

    const created = await w.browser.post('/tickets/new', { email: 'f@example.com', subject: 'Fields', body: 'x', priority: 'normal', [`field_${order}`]: '1234', [`field_${plan}`]: 'Pro' });
    expect(created.status).toBe(303);
    const n = created.headers.get('Location')!.split('/').pop();
    let page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('value="1234"');

    expect((await w.browser.post(`/tickets/${n}/fields`, { [`field_${order}`]: 'abc' })).status).toBe(400);
    expect((await w.browser.post(`/tickets/${n}/fields`, { [`field_${plan}`]: 'Gold' })).status).toBe(400);
    expect((await w.browser.post(`/tickets/${n}/fields`, { [`field_${order}`]: '', [`field_${plan}`]: 'Free' })).status).toBe(303);
    page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).not.toContain('value="1234"');
    expect(page).toContain('details');

    // Public web form shows only public fields.
    const form = await (await new Browser().get(`/w/${w.slug}/new`)).text();
    expect(form).toContain(`field_${plan}`);
    expect(form).not.toContain(`field_${order}`);
  });

  it('can be edited without changing type, key or stored values', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/fields', { label: 'Plan', type: 'select', options: 'Free, Pro' });
    const id = await fieldId(w, 'plan');
    const t = await w.browser.post('/tickets/new', { email: 'f@example.com', subject: 'x', body: 'x', priority: 'normal', [`field_${id}`]: 'Free' });
    expect(t.status).toBe(303);
    expect(await (await w.browser.get('/settings/fields')).text()).toContain(`action="/settings/fields/${id}"`);

    expect((await w.browser.post(`/settings/fields/${id}`, { label: 'Plan', options: 'Only one' })).status).toBe(400);
    expect((await w.browser.post(`/settings/fields/${id}`, { label: 'Subscription', options: 'Pro, Enterprise', public: '1', type: 'text' })).status).toBe(303);
    const f = await env.DB.prepare('SELECT key, label, type, options, public FROM custom_fields WHERE workspace_id = ?1').bind(w.workspaceId).first();
    expect(f).toEqual({ key: 'plan', label: 'Subscription', type: 'select', options: JSON.stringify(['Pro', 'Enterprise']), public: 1 });
    // A removed option stays on tickets that already had it.
    const v = await env.DB.prepare('SELECT value FROM ticket_field_values WHERE workspace_id = ?1 AND field_id = ?2').bind(w.workspaceId, id).first<{ value: string }>();
    expect(v?.value).toBe('Free');
    expect((await w.browser.post('/settings/fields/nope', { label: 'x' })).status).toBe(404);
  });

  it('are exposed in the API by key', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/fields', { label: 'Order number', type: 'text' });
    const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'k', w.userId);
    const res = await api(key, 'POST', '/api/v1/tickets', { subject: 'API', body: 'x', requester: { email: 'a@example.com' }, fields: { order_number: 'A-1' } });
    expect(res.status).toBe(201);
    expect(res.json.data.fields).toEqual({ order_number: 'A-1' });
    const bad = await api(key, 'PATCH', `/api/v1/tickets/${res.json.data.number}`, { fields: { nope: 'x' } });
    expect(bad.status).toBe(422);
    const upd = await api(key, 'PATCH', `/api/v1/tickets/${res.json.data.number}`, { fields: { order_number: 'B-2' } });
    expect(upd.json.data.fields).toEqual({ order_number: 'B-2' });
  });

  it('includes field values in webhook ticket payloads', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/fields', { label: 'Order number', type: 'text' });
    await w.browser.post('/settings/webhooks', { url: 'https://hooks.example.com/f', events: 'ticket.created' });
    const order = await fieldId(w, 'order_number');
    await w.browser.post('/tickets/new', { email: 'f@example.com', subject: 'Hooked', body: 'x', priority: 'normal', [`field_${order}`]: 'Z-9' });
    const d = await env.DB.prepare("SELECT payload FROM webhook_deliveries WHERE workspace_id = ?1 AND event = 'ticket.created'").bind(w.workspaceId).first<{ payload: string }>();
    expect(JSON.parse(d!.payload).data.ticket.fields).toEqual({ order_number: 'Z-9' });
  });

  it('cannot write another workspace’s fields', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/settings/fields', { label: 'Secret', type: 'text' });
    const secret = await fieldId(a, 'secret');
    const t = await b.browser.post('/tickets/new', { email: 'x@example.com', subject: 'B', body: 'x', priority: 'normal', [`field_${secret}`]: 'pwn' });
    expect(t.status).toBe(303);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM ticket_field_values WHERE field_id = ?1').bind(secret).first<{ n: number }>();
    expect(n!.n).toBe(0);
    expect((await b.browser.post(`/settings/fields/${secret}/delete`)).status).toBe(404);
  });
});
