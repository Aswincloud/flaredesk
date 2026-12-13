import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApiKey } from '../src/lib/apikeys';
import { createChatwootToken } from '../src/channels/chatwoot';
import { scoped } from '../src/lib/db';
import { BASE, makeWorkspace } from './helpers';

async function call(key: string, method: string, path: string, body?: unknown) {
  const res = await exports.default.fetch(
    new Request(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: res.status, json: (await res.json()) as any };
}

async function setup() {
  const w = await makeWorkspace();
  const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'test', w.userId);
  return { w, key };
}

describe('REST API v1: members and groups', () => {
  it('lists members and groups and sets group_id on tickets', async () => {
    const { w, key } = await setup();
    const other = await setup();
    await w.browser.post('/settings/groups', { name: 'API team' });
    const members = await call(key, 'GET', '/api/v1/members');
    expect(members.json.data.map((m: { email: string }) => m.email)).toEqual([w.email]);
    const groups = await call(key, 'GET', '/api/v1/groups');
    expect(groups.json.data[0]).toMatchObject({ name: 'API team', auto_assign: 'off', member_ids: [] });
    const g = groups.json.data[0].id;
    const created = await call(key, 'POST', '/api/v1/tickets', { subject: 'G', body: 'x', requester: { email: 'g@example.com' }, group_id: g });
    expect(created.json.data.group_id).toBe(g);
    const moved = await call(key, 'PATCH', `/api/v1/tickets/${created.json.data.number}`, { group_id: null });
    expect(moved.json.data.group_id).toBeNull();
    // Another workspace's group is rejected.
    expect((await call(other.key, 'POST', '/api/v1/tickets', { subject: 'G', body: 'x', requester: { email: 'g@example.com' }, group_id: g })).status).toBe(422);
  });
});

describe('REST API v1: attachments', () => {
  it('uploads base64 attachments and downloads them, scoped to the key', async () => {
    const { key } = await setup();
    const other = await setup();
    const content = btoa('hello file');
    const created = await call(key, 'POST', '/api/v1/tickets', {
      subject: 'With file',
      body: 'see attached',
      requester: { email: 'f@example.com' },
      attachments: [{ filename: 'note.txt', content_type: 'text/plain', content_base64: content }],
    });
    expect(created.status).toBe(201);
    const n = created.json.data.number;
    const reply = await call(key, 'POST', `/api/v1/tickets/${n}/messages`, { body: 'and another', attachments: [{ filename: 'b.txt', content_base64: btoa('second') }] });
    expect(reply.json.data.attachments[0].filename).toBe('b.txt');

    const t = await call(key, 'GET', `/api/v1/tickets/${n}`);
    const att = t.json.data.messages[0].attachments[0];
    expect(att).toMatchObject({ filename: 'note.txt', size: 10 });
    const dl = await exports.default.fetch(new Request(`${BASE}/api/v1/attachments/${att.id}`, { headers: { Authorization: `Bearer ${key}` } }));
    expect(dl.headers.get('Content-Disposition')).toContain('attachment');
    expect(await dl.text()).toBe('hello file');
    expect((await call(other.key, 'GET', `/api/v1/attachments/${att.id}`)).status).toBe(404);

    const bad = await call(key, 'POST', `/api/v1/tickets/${n}/messages`, { body: 'x', attachments: [{ filename: 'x', content_base64: '***' }] });
    expect(bad.status).toBe(422);
  });
});

describe('REST API v1: contacts and articles', () => {
  it('lists and gets contacts and articles of the key’s workspace only', async () => {
    const { w, key } = await setup();
    const other = await setup();
    await w.browser.post('/tickets/new', { email: 'api-contact@example.com', name: 'Api Person', subject: 'Hello', body: 'x', priority: 'normal' });
    await other.w.browser.post('/tickets/new', { email: 'hidden@example.com', subject: 'Other', body: 'x', priority: 'normal' });
    await w.browser.post('/kb/new', { title: 'Public guide', body: '# Hi', published: '1' });
    await w.browser.post('/kb/new', { title: 'Draft guide', body: 'wip' });

    const list = await call(key, 'GET', '/api/v1/contacts?q=api-contact');
    expect(list.status).toBe(200);
    expect(list.json.data).toHaveLength(1);
    const id = list.json.data[0].id;
    const one = await call(key, 'GET', `/api/v1/contacts/${id}`);
    expect(one.json.data.tickets[0].subject).toBe('Hello');
    expect((await call(other.key, 'GET', `/api/v1/contacts/${id}`)).status).toBe(404);
    expect((await call(key, 'GET', '/api/v1/contacts?q=hidden')).json.data).toHaveLength(0);

    const all = await call(key, 'GET', '/api/v1/articles');
    expect(all.json.data.map((a: { title: string }) => a.title).sort()).toEqual(['Draft guide', 'Public guide']);
    const pub = await call(key, 'GET', '/api/v1/articles?published=true');
    expect(pub.json.data).toHaveLength(1);
    expect(pub.json.data[0].url).toContain(`/w/${w.slug}/kb/public-guide`);
    expect((await call(key, 'GET', '/api/v1/articles/public-guide')).json.data.body_markdown).toBe('# Hi');
    expect((await call(other.key, 'GET', '/api/v1/articles/public-guide')).status).toBe(404);
  });
});

describe('REST API v1', () => {
  it('rejects missing and bad keys', async () => {
    const res = await exports.default.fetch(new Request(BASE + '/api/v1/tickets'));
    expect(res.status).toBe(401);
    expect((await call('fdk_aaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'GET', '/api/v1/tickets')).status).toBe(401);
  });

  it('creates, reads, lists, replies to and updates tickets', async () => {
    const { w, key } = await setup();
    const created = await call(key, 'POST', '/api/v1/tickets', {
      subject: 'API ticket',
      body: 'Created by a script',
      requester: { email: 'Mia@Example.com', name: 'Mia' },
      priority: 'urgent',
      tags: ['Integration'],
    });
    expect(created.status).toBe(201);
    const n = created.json.data.number;
    expect(created.json.data).toMatchObject({ subject: 'API ticket', status: 'new', priority: 'urgent', channel: 'api', tags: ['integration'] });
    expect(created.json.data.requester.email).toBe('mia@example.com');
    expect(created.json.data.first_response_due_at).toMatch(/Z$/);

    const list = await call(key, 'GET', '/api/v1/tickets?priority=urgent');
    expect(list.status).toBe(200);
    expect(list.json.data.map((t: any) => t.number)).toContain(n);

    const msg = await call(key, 'POST', `/api/v1/tickets/${n}/messages`, { body: 'Hello from the API' });
    expect(msg.status).toBe(201);
    expect(msg.json.data.public).toBe(true);
    const note = await call(key, 'POST', `/api/v1/tickets/${n}/messages`, { body: 'internal', public: false });
    expect(note.json.data.public).toBe(false);

    const upd = await call(key, 'PATCH', `/api/v1/tickets/${n}`, { status: 'solved', assignee_id: w.userId, tags: ['a', 'b'] });
    expect(upd.status).toBe(200);
    expect(upd.json.data).toMatchObject({ status: 'solved', assignee_id: w.userId, tags: ['a', 'b'] });

    const one = await call(key, 'GET', `/api/v1/tickets/${n}`);
    expect(one.json.data.messages).toHaveLength(3);

    const mails = await env.DB.prepare("SELECT * FROM outbox WHERE workspace_id = ?1 AND to_addr = 'mia@example.com'").bind(w.workspaceId).all();
    // The public reply plus the CSAT survey sent on solve; no ack unless notify_requester.
    const subjects = mails.results.map((m) => String(m['subject']));
    expect(subjects).toHaveLength(2);
    expect(subjects.filter((s) => s.startsWith('How did we do?'))).toHaveLength(1);
  });

  it('validates input with clear errors', async () => {
    const { key } = await setup();
    const bad = await call(key, 'POST', '/api/v1/tickets', { subject: '', requester: { email: 'nope' }, priority: 'meh' });
    expect(bad.status).toBe(422);
    expect(bad.json.error.code).toBe('validation_failed');
    expect(bad.json.error.message).toContain('subject is required');
    expect(bad.json.error.message).toContain('requester.email');
    const notJson = await exports.default.fetch(new Request(BASE + '/api/v1/tickets', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: 'xx' }));
    expect(notJson.status).toBe(400);
    expect((await call(key, 'PATCH', '/api/v1/tickets/999999', { status: 'open' })).status).toBe(404);
    expect((await call(key, 'GET', '/api/v1/nope')).status).toBe(404);
  });

  it("isolates workspaces: a key never reaches another workspace's tickets", async () => {
    const a = await setup();
    const b = await setup();
    const t = await call(a.key, 'POST', '/api/v1/tickets', { subject: 'A only', body: 'x', requester: { email: 'z@example.com' } });
    const n = t.json.data.number;
    // B's own numbering may collide, so make sure B sees B's data, never A's.
    const got = await call(b.key, 'GET', `/api/v1/tickets/${n}`);
    if (got.status === 200) expect(got.json.data.subject).not.toBe('A only');
    else expect(got.status).toBe(404);
    const list = await call(b.key, 'GET', '/api/v1/tickets?status=all');
    expect(list.json.data.some((x: any) => x.subject === 'A only')).toBe(false);
    const patch = await call(b.key, 'PATCH', `/api/v1/tickets/${n}`, { status: 'closed' });
    expect(patch.status === 404 || patch.json.data.subject !== 'A only').toBe(true);
    const still = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(a.w.workspaceId, n).first<{ status: string }>();
    expect(still!.status).toBe('new');
  });

  it('revoked keys stop working', async () => {
    const { w, key } = await setup();
    await env.DB.prepare('UPDATE api_keys SET revoked_at = 1 WHERE workspace_id = ?1').bind(w.workspaceId).run();
    expect((await call(key, 'GET', '/api/v1/tickets')).status).toBe(401);
  });
});

describe('Chatwoot integration', () => {
  async function post(token: string, payload: unknown) {
    const res = await exports.default.fetch(
      new Request(`${BASE}/integrations/chatwoot/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
    );
    return { status: res.status, json: (await res.json()) as any };
  }

  it('creates a ticket from a Chatwoot message and appends later messages', async () => {
    const w = await makeWorkspace();
    const ws = scoped(env.DB, w.workspaceId);
    await ws.run("UPDATE workspaces SET chatwoot_base_url = 'https://chat.example.com' WHERE workspace_id = ?1");
    const token = await createChatwootToken(ws);
    const conv = { id: 77, display_id: 7, meta: { sender: { name: 'Nina', email: 'nina@example.com' } } };
    const first = await post(token, { event: 'message_created', message_type: 'incoming', content: 'My order is wrong', account: { id: 3 }, conversation: conv, sender: { name: 'Nina' } });
    expect(first.status).toBe(201);
    const n = first.json.ticket;
    const t = await ws.first<{ channel: string; external_ref: string; external_url: string; id: string }>('SELECT * FROM tickets WHERE workspace_id = ?1 AND number = ?2', n);
    expect(t).toMatchObject({ channel: 'chatwoot', external_ref: 'chatwoot:3:7', external_url: 'https://chat.example.com/app/accounts/3/conversations/7' });

    const reply = await post(token, { event: 'message_created', message_type: 'outgoing', content: 'Sorry, fixing it', account: { id: 3 }, conversation: conv, sender: { name: 'Olga' } });
    expect(reply.json).toEqual({ action: 'appended', ticket: n });
    const note = await post(token, { event: 'message_created', message_type: 'outgoing', private: true, content: 'internal', account: { id: 3 }, conversation: conv, sender: { name: 'Olga' } });
    expect(note.json.action).toBe('appended');
    const msgs = await ws.all<{ public: number; author_type: string }>('SELECT public, author_type FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at, rowid', t!.id);
    expect(msgs.map((m) => [m.author_type, m.public])).toEqual([
      ['contact', 1],
      ['agent', 1],
      ['agent', 0],
    ]);
    // Chatwoot already delivered the agent message, so we must not email it.
    const mails = await ws.all("SELECT * FROM outbox WHERE workspace_id = ?1 AND to_addr = 'nina@example.com'");
    expect(mails).toHaveLength(0);

    const ignored = await post(token, { event: 'conversation_status_changed', id: 7 });
    expect(ignored.json.action).toBe('ignored');
  });

  it('accepts the simple JSON shape and rejects bad tokens', async () => {
    const w = await makeWorkspace();
    const token = await createChatwootToken(scoped(env.DB, w.workspaceId));
    const r = await post(token, { email: 'omar@example.com', name: 'Omar', subject: 'Escalated from chat', body: 'Needs a refund', conversation_url: 'https://chat.example.com/x/1' });
    expect(r.status).toBe(201);
    expect((await post('cw_wrongwrongwrongwrongwrong', { email: 'x@example.com' })).status).toBe(404);
  });
});

describe('REST API v1: key scopes', () => {
  it('read key can GET but gets 403 forbidden on POST and PATCH', async () => {
    const w = await makeWorkspace();
    const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'ro', w.userId, { scope: 'read' });
    expect((await call(key, 'GET', '/api/v1/tickets')).status).toBe(200);
    const post = await call(key, 'POST', '/api/v1/tickets', { subject: 'x', body: 'y', requester: { email: 'a@example.com' } });
    expect(post.status).toBe(403);
    expect(post.json.error.code).toBe('forbidden');
    expect((await call(key, 'PATCH', '/api/v1/tickets/1', { status: 'open' })).status).toBe(403);
  });

  it('keys created without options keep full access', async () => {
    const { key } = await setup();
    const res = await call(key, 'POST', '/api/v1/tickets', { subject: 'x', body: 'y', requester: { email: 'a@example.com' } });
    expect(res.status).toBe(201);
  });

  it('an mcp key is refused by /api/v1', async () => {
    const w = await makeWorkspace();
    const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'mcp', w.userId, { kind: 'mcp', userId: w.userId, expiresAt: Date.now() + 86_400_000 });
    expect((await call(key, 'GET', '/api/v1/tickets')).status).toBe(401);
  });

  it('an expired key is refused', async () => {
    const w = await makeWorkspace();
    const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'old', w.userId, { expiresAt: Date.now() - 1 });
    expect((await call(key, 'GET', '/api/v1/tickets')).status).toBe(401);
  });

  it('settings form stores the chosen scope, default read', async () => {
    const w = await makeWorkspace();
    const scopeOf = async (name: string) =>
      (await env.DB.prepare('SELECT scope FROM api_keys WHERE workspace_id = ?1 AND name = ?2').bind(w.workspaceId, name).first<{ scope: string }>())?.scope;
    await w.browser.post('/settings/api-keys', { name: 'k' });
    expect(await scopeOf('k')).toBe('read');
    await w.browser.post('/settings/api-keys', { name: 'k2', scope: 'read_write' });
    expect(await scopeOf('k2')).toBe('read_write');
    const bad = await w.browser.post('/settings/api-keys', { name: 'k3', scope: 'admin' });
    expect(bad.status).toBe(400);
    expect(await scopeOf('k3')).toBeUndefined();
  });
});
