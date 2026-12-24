import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatwootConversation, copyReplyToChatwoot, createChatwootToken } from '../src/channels/chatwoot';
import { scoped } from '../src/lib/db';
import { slaTargets } from '../src/lib/tickets';
import { BASE, Browser, makeWorkspace } from './helpers';

afterEach(() => vi.restoreAllMocks());

async function post(token: string, payload: unknown) {
  const res = await exports.default.fetch(
    new Request(`${BASE}/integrations/chatwoot/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
  );
  return { status: res.status, json: (await res.json()) as any };
}

async function rows<T>(sql: string, ...p: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...p).all<T>()).results;
}

/** Path of a portal URL returned by the integration; it must be on the configured public origin. */
function linkPath(url: unknown): string {
  expect(typeof url).toBe('string');
  const m = /^https:\/\/desk\.test(\/p\/[A-Za-z0-9_-]{40,})$/.exec(url as string);
  if (!m) throw new Error('not a portal URL: ' + String(url));
  return m[1]!;
}

async function setup() {
  const w = await makeWorkspace();
  const ws = scoped(env.DB, w.workspaceId);
  await ws.run("UPDATE workspaces SET chatwoot_base_url = 'https://chat.example.com' WHERE workspace_id = ?1");
  const token = await createChatwootToken(ws);
  return { w, ws, token };
}

const ticketByNumber = (ws: ReturnType<typeof scoped>, n: number) =>
  ws.first<{ id: string; number: number; priority: string; status: string; created_at: number; first_response_due_at: number | null; resolution_due_at: number | null }>(
    'SELECT * FROM tickets WHERE workspace_id = ?1 AND number = ?2',
    n,
  );

describe('Chatwoot ticket links', () => {
  it('portal_link on create returns a link that opens only that ticket', async () => {
    const { w, ws, token } = await setup();
    // Another ticket of the same contact, which the link must not reveal.
    const other = await post(token, { email: 'wa@example.com', name: 'Wanda', subject: 'Older issue', body: 'older secret body', conversation_id: 1, account_id: 2 });
    expect(other.status).toBe(201);
    expect(other.json.portal_url).toBeUndefined();

    const r = await post(token, { email: 'wa@example.com', name: 'Wanda', phone: '+15550100', subject: 'Broken order', body: 'It arrived broken', conversation_id: 2, account_id: 2, portal_link: true });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ action: 'created', ticket: expect.any(Number) });
    const link = linkPath(r.json.portal_url);
    // A Chatwoot private note on the ticket: internal, never on the portal.
    await post(token, {
      event: 'message_created',
      message_type: 'outgoing',
      private: true,
      content: 'internal only note',
      account: { id: 2 },
      conversation: { display_id: 2, meta: { sender: { name: 'Wanda', email: 'wa@example.com' } } },
      sender: { name: 'Olga' },
    });

    // The token is stored as a ticket-scoped hash.
    const t = (await ticketByNumber(ws, r.json.ticket))!;
    const tok = await rows<{ ticket_id: string | null }>('SELECT ticket_id FROM portal_tokens WHERE workspace_id = ?1 AND ticket_id = ?2', w.workspaceId, t.id);
    expect(tok).toHaveLength(1);

    const visitor = new Browser();
    const open = await visitor.get(link);
    expect(open.status).toBe(303);
    expect(open.headers.get('Location')).toBe(`${link}/t/${r.json.ticket}`);
    const page = await (await visitor.get(`${link}/t/${r.json.ticket}`)).text();
    expect(page).toContain('It arrived broken');
    expect(page).not.toContain('internal only note');
    expect(page).not.toContain('Older issue');
    expect(page).not.toContain(`href="${link}"`); // no "all my requests"
    expect(page).not.toContain(`${link}/new`);
    // The contact's other ticket, and new requests, stay closed to this link.
    expect((await visitor.get(`${link}/t/${other.json.ticket}`)).status).toBe(404);
    expect((await visitor.get(`${link}/new`)).status).toBe(404);
    expect((await visitor.post(`${link}/new`, { subject: 'x', body: 'y' })).status).toBe(404);
    // It can reply to its own ticket.
    expect((await visitor.post(`${link}/t/${r.json.ticket}/reply`, { body: 'Photo attached later' })).status).toBe(303);
  });

  it('a link-only call for an open ticket returns a fresh working link and appends nothing', async () => {
    const { ws, token } = await setup();
    const created = await post(token, { phone: '+15550111', name: 'Ines', body: 'Need help', conversation_id: 50, account_id: 1, portal_link: true });
    const t = (await ticketByNumber(ws, created.json.ticket))!;
    const before = await rows('SELECT id FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2', ws.workspaceId, t.id);

    const r = await post(token, { conversation_id: 50, account_id: 1, portal_link: true });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ action: 'exists', ticket: created.json.ticket });
    expect(r.json.portal_url).not.toBe(created.json.portal_url);
    const after = await rows('SELECT id FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2', ws.workspaceId, t.id);
    expect(after).toHaveLength(before.length);
    expect(await rows('SELECT id FROM tickets WHERE workspace_id = ?1', ws.workspaceId)).toHaveLength(1);

    // Both the old and the new link work.
    const v = new Browser();
    for (const url of [created.json.portal_url, r.json.portal_url]) {
      const page = await v.get(`${linkPath(url)}/t/${created.json.ticket}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Need help');
    }

    // With a body, the message is appended and a link comes back too.
    const appended = await post(token, { conversation_id: 50, account_id: 1, body: 'More details', portal_link: true });
    expect(appended.json).toMatchObject({ action: 'appended', ticket: created.json.ticket });
    linkPath(appended.json.portal_url);
  });

  it('a link-only call with no open ticket is ignored and creates nothing', async () => {
    const { ws, token } = await setup();
    const r = await post(token, { conversation_id: 999, account_id: 1, name: 'Nobody', phone: '+15550199', portal_link: true });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ action: 'ignored' });
    // A closed ticket for the conversation doesn't count either.
    const c = await post(token, { name: 'Cleo', body: 'old', conversation_id: 998, account_id: 1 });
    await ws.run("UPDATE tickets SET status = 'closed' WHERE workspace_id = ?1 AND number = ?2", c.json.ticket);
    expect((await post(token, { conversation_id: 998, account_id: 1, portal_link: true })).json).toEqual({ action: 'ignored' });
    expect(await rows('SELECT id FROM tickets WHERE workspace_id = ?1', ws.workspaceId)).toHaveLength(1);
    expect(await rows('SELECT id FROM portal_tokens WHERE workspace_id = ?1', ws.workspaceId)).toHaveLength(0);
  });

  it("another workspace's integration can't reach this ticket", async () => {
    const a = await setup();
    const b = await setup();
    const created = await post(a.token, { name: 'Alma', phone: '+15550123', body: 'Workspace A secret', conversation_id: 7, account_id: 1 });
    // Same conversation reference through B's integration: B has no such ticket.
    expect((await post(b.token, { conversation_id: 7, account_id: 1, portal_link: true })).json).toEqual({ action: 'ignored' });
    const own = await post(b.token, { name: 'Alma', phone: '+15550123', body: 'Workspace B text', conversation_id: 7, account_id: 1, portal_link: true });
    expect(own.status).toBe(201);
    const link = linkPath(own.json.portal_url);
    const v = new Browser();
    const res = await v.get(`${link}/t/${created.json.ticket}`);
    if (res.status === 200) expect(await res.text()).not.toContain('Workspace A secret');
    else expect(res.status).toBe(404);
    const mine = await (await v.get(`${link}/t/${own.json.ticket}`)).text();
    expect(mine).toContain('Workspace B text');
    expect(mine).not.toContain('Workspace A secret');
  });

  it('priority sets priority and SLA due times on create only; invalid values are ignored', async () => {
    const { ws, token } = await setup();
    const r = await post(token, { name: 'Ugo', phone: '+15550133', body: 'Down!', conversation_id: 60, account_id: 1, priority: 'urgent' });
    const t = (await ticketByNumber(ws, r.json.ticket))!;
    expect(t.priority).toBe('urgent');
    const urgent = await slaTargets(ws, 'urgent', t.created_at);
    const normal = await slaTargets(ws, 'normal', t.created_at);
    expect(urgent.fr).not.toBe(normal.fr);
    expect({ fr: t.first_response_due_at, res: t.resolution_due_at }).toEqual(urgent);
    // On an existing ticket, priority changes nothing.
    await post(token, { conversation_id: 60, account_id: 1, body: 'still down', priority: 'low' });
    expect((await ticketByNumber(ws, r.json.ticket))!.priority).toBe('urgent');

    for (const bad of ['critical', 3, null, 'URGENT']) {
      const x = await post(token, { name: 'Vic', phone: '+15550144', body: 'x', priority: bad });
      expect(x.status).toBe(201);
      const row = (await ticketByNumber(ws, x.json.ticket))!;
      expect(row.priority).toBe('normal');
      expect({ fr: row.first_response_due_at, res: row.resolution_due_at }).toEqual(await slaTargets(ws, 'normal', row.created_at));
    }
  });

  it('only simple JSON can ask for a link', async () => {
    const { token } = await setup();
    const r = await post(token, {
      event: 'message_created',
      message_type: 'incoming',
      content: 'hi',
      portal_link: true,
      account: { id: 1 },
      conversation: { display_id: 70, meta: { sender: { name: 'Wes' } } },
      sender: { name: 'Wes' },
    });
    expect(r.status).toBe(201);
    expect(r.json.portal_url).toBeUndefined();
  });
});

describe('portal pages are not indexed', () => {
  it('sends X-Robots-Tag, no-store and a robots meta tag', async () => {
    const { w, token } = await setup();
    const r = await post(token, { name: 'Rob', phone: '+15550155', body: 'index me not', conversation_id: 80, account_id: 1, portal_link: true });
    const link = linkPath(r.json.portal_url);
    const v = new Browser();
    for (const path of [link, `${link}/t/${r.json.ticket}`, `${link}/t/${r.json.ticket}/thread`, '/p/not-a-real-token', `/w/${w.slug}/portal`]) {
      const res = await v.get(path);
      expect(res.headers.get('X-Robots-Tag'), path).toBe('noindex, nofollow');
      expect(res.headers.get('Cache-Control'), path).toMatch(/no-store/);
      expect(res.headers.get('Cache-Control'), path).toMatch(/private|no-store/);
    }
    expect(await (await v.get(`${link}/t/${r.json.ticket}`)).text()).toContain('<meta name="robots" content="noindex"/>');
    expect(await (await v.get(`/w/${w.slug}/portal`)).text()).toContain('<meta name="robots" content="noindex"/>');
    // The public web form and help center stay indexable.
    expect((await v.get(`/w/${w.slug}/new`)).headers.get('X-Robots-Tag')).toBeNull();
  });
});

describe('portal replies copied back to Chatwoot', () => {
  type Call = { url: string; headers: Headers; body: any };
  function spyChatwoot(): Call[] {
    const calls: Call[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      if (req.url.startsWith('https://chat.example.com/')) calls.push({ url: req.url, headers: req.headers, body: await req.json() });
      return new Response('{}', { status: 200 });
    });
    return calls;
  }
  const settle = () => new Promise((r) => setTimeout(r, 50));

  it('stores the API token write-only and posts a private note on portal replies', async () => {
    const { w, ws, token } = await setup();
    const secret = 'cwApiTok3nXYZsecretvalue';
    expect((await w.browser.post('/settings/chatwoot', { chatwoot_base_url: 'https://chat.example.com', chatwoot_api_token: 'bad token!' })).status).toBe(400);
    const saved = await (await w.browser.post('/settings/chatwoot', { chatwoot_base_url: 'https://chat.example.com', chatwoot_api_token: secret })).text();
    expect(saved).not.toContain(secret);
    const page = await (await w.browser.get('/settings/email')).text();
    expect(page).not.toContain(secret);
    expect(page).toContain('Chatwoot API access token');
    expect(page).toMatch(/\(set\)/);
    // Saving with the field blank keeps it.
    await w.browser.post('/settings/chatwoot', { chatwoot_base_url: 'https://chat.example.com' });
    expect((await ws.first<{ t: string }>('SELECT chatwoot_api_token AS t FROM workspaces WHERE workspace_id = ?1'))!.t).toBe(secret);
    const audit = await rows<{ detail: string | null }>("SELECT * FROM audit_log WHERE workspace_id = ?1 AND action = 'chatwoot.api_token'", w.workspaceId);
    expect(JSON.stringify(audit)).not.toContain(secret);

    const calls = spyChatwoot();
    const r = await post(token, { name: 'Pat', phone: '+15550166', body: 'hello', conversation_id: 812, account_id: 4, portal_link: true });
    // A message arriving from Chatwoot is never sent back.
    await post(token, {
      event: 'message_created',
      message_type: 'incoming',
      content: 'from chatwoot',
      account: { id: 4 },
      conversation: { display_id: 812, meta: { sender: { name: 'Pat' } } },
      sender: { name: 'Pat' },
    });
    await settle();
    expect(calls).toHaveLength(0);

    const v = new Browser();
    const link = linkPath(r.json.portal_url);
    expect((await v.post(`${link}/t/${r.json.ticket}/reply`, { body: 'It is still broken' })).status).toBe(303);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.url).toBe('https://chat.example.com/api/v1/accounts/4/conversations/812/messages');
    expect(calls[0]!.headers.get('api_access_token')).toBe(secret);
    expect(calls[0]!.body).toEqual({ content: `Customer replied on ticket #${r.json.ticket} via the ticket link:\n\nIt is still broken`, message_type: 'outgoing', private: true });

    // Clearing the token stops the copies.
    await w.browser.post('/settings/chatwoot', { chatwoot_base_url: 'https://chat.example.com', clear_chatwoot_api_token: '1' });
    expect((await ws.first<{ t: string | null }>('SELECT chatwoot_api_token AS t FROM workspaces WHERE workspace_id = ?1'))!.t).toBeNull();
    expect((await v.post(`${link}/t/${r.json.ticket}/reply`, { body: 'again' })).status).toBe(303);
    await settle();
    expect(calls).toHaveLength(1);
  });

  it('makes no call without a token or for tickets that did not come from Chatwoot', async () => {
    const { w, ws, token } = await setup();
    const calls = spyChatwoot();
    const r = await post(token, { name: 'Quin', phone: '+15550177', body: 'hi', conversation_id: 813, account_id: 4, portal_link: true });
    const v = new Browser();
    expect((await v.post(`${linkPath(r.json.portal_url)}/t/${r.json.ticket}/reply`, { body: 'no token yet' })).status).toBe(303);
    await settle();
    expect(calls).toHaveLength(0);

    // Token set, but a web-form ticket has no Chatwoot conversation.
    await ws.run("UPDATE workspaces SET chatwoot_api_token = 'cwApiTok3nXYZsecretvalue' WHERE workspace_id = ?1");
    const html = await (await v.post(`/w/${w.slug}/new`, { name: 'Web', email: 'web@example.com', subject: 'Web form', body: 'b' })).text();
    const webLink = /https:\/\/desk\.test(\/p\/[A-Za-z0-9_-]+)/.exec(html)![1]!;
    const n = (await rows<{ number: number }>("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Web form'", w.workspaceId))[0]!.number;
    expect((await v.post(`${webLink}/t/${n}/reply`, { body: 'web reply' })).status).toBe(303);
    await settle();
    expect(calls).toHaveLength(0);
  });

  it('refuses unsafe conversation refs and base URLs', async () => {
    expect(chatwootConversation('chatwoot:1:2')).toEqual({ account: '1', conversation: '2' });
    expect(chatwootConversation('chatwoot:0:2')).toBeNull();
    expect(chatwootConversation('chatwoot:1/../x:2')).toBeNull();
    expect(chatwootConversation('chatwoot:1:2/../../x')).toBeNull();
    expect(chatwootConversation(null)).toBeNull();
    const spy = vi.spyOn(globalThis, 'fetch');
    const t = { number: 1, external_ref: 'chatwoot:1:2' };
    expect(await copyReplyToChatwoot({ chatwoot_base_url: 'http://chat.example.com', chatwoot_api_token: 'abcdefgh12' }, t, 'x')).toBe(false);
    expect(await copyReplyToChatwoot({ chatwoot_base_url: 'https://127.0.0.1', chatwoot_api_token: 'abcdefgh12' }, t, 'x')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    // A failing Chatwoot is logged without the token and never throws.
    spy.mockResolvedValue(new Response('no', { status: 401 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await copyReplyToChatwoot({ chatwoot_base_url: 'https://chat.example.com', chatwoot_api_token: 'abcdefgh12' }, t, 'x')).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('abcdefgh12');
    spy.mockRejectedValue(new Error('network abcdefgh12'));
    expect(await copyReplyToChatwoot({ chatwoot_base_url: 'https://chat.example.com', chatwoot_api_token: 'abcdefgh12' }, t, 'x')).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('abcdefgh12');
  });

  it('note on create is an internal note: agents see it, the ticket link does not', async () => {
    const { ws, token } = await setup();
    const r = await post(token, {
      phone: '+15550122', name: 'Nia', subject: 'Login broken', body: 'i cant login in this site',
      note: 'Bot summary. Chatwoot: https://chat.example.com/app/accounts/2/conversations/65',
      conversation_id: 65, account_id: 2, portal_link: true,
    });
    expect(r.status).toBe(201);
    const t = (await ticketByNumber(ws, r.json.ticket))!;
    const msgs = await rows<{ author_type: string; public: number; body_text: string }>(
      'SELECT author_type, public, body_text FROM messages WHERE ticket_id = ?1 ORDER BY created_at, rowid', t.id);
    expect(msgs).toEqual([
      expect.objectContaining({ author_type: 'contact', public: 1, body_text: 'i cant login in this site' }),
      expect.objectContaining({ author_type: 'system', public: 0, body_text: expect.stringContaining('Bot summary') }),
    ]);
    const b = new Browser();
    const link = linkPath(r.json.portal_url);
    await b.get(link);
    const page = await (await b.get(`${link}/t/${r.json.ticket}`)).text();
    expect(page).toContain('i cant login in this site');
    expect(page).not.toContain('Bot summary');
    expect(page).not.toContain('chat.example.com/app');
    // Only on create: a later call's note is ignored rather than piling up.
    await post(token, { conversation_id: 65, account_id: 2, body: 'still broken', note: 'second note' });
    expect((await rows('SELECT 1 FROM messages WHERE ticket_id = ?1 AND body_text = ?2', t.id, 'second note')).length).toBe(0);
  });

  it('append_only never creates a ticket, but still appends to an open one', async () => {
    const { ws, token } = await setup();
    const evt = (content: string) => ({ event: 'message_created', message_type: 'incoming', content, append_only: true,
      conversation: { id: 77, meta: { sender: { name: 'Pat' } } }, sender: { name: 'Pat', type: 'contact' }, account: { id: 2 } });
    expect((await post(token, evt('Hi'))).json).toEqual({ action: 'ignored' });
    expect((await post(token, { name: 'Pat', body: 'Hi', conversation_id: 77, account_id: 2, append_only: true })).json).toEqual({ action: 'ignored' });
    expect((await rows('SELECT 1 FROM tickets WHERE external_ref = ?1', 'chatwoot:2:77')).length).toBe(0);
    const created = await post(token, { name: 'Pat', subject: 'Broken', body: 'It broke', conversation_id: 77, account_id: 2 });
    expect(created.json.action).toBe('created');
    const appended = await post(token, evt('More details'));
    expect(appended.json).toMatchObject({ action: 'appended', ticket: created.json.ticket });
    const t = (await ticketByNumber(ws, created.json.ticket))!;
    expect((await rows('SELECT 1 FROM messages WHERE ticket_id = ?1 AND body_text = ?2', t.id, 'More details')).length).toBe(1);
  });

  it('lookup reports the status, closed included, and writes nothing', async () => {
    const { w, ws, token } = await setup();
    const q = { conversation_id: 88, account_id: 2, lookup: true };
    // Even with a body and a name, it never creates.
    expect((await post(token, { ...q, name: 'Lee', body: 'hello' })).json).toEqual({ action: 'ignored' });
    expect((await rows('SELECT 1 FROM tickets WHERE workspace_id = ?1', w.workspaceId)).length).toBe(0);

    const c = await post(token, { name: 'Lee', subject: 'Empty box', body: 'It was empty', conversation_id: 88, account_id: 2 });
    expect(c.json).toMatchObject({ action: 'created', status: 'new' });
    const t = (await ticketByNumber(ws, c.json.ticket))!;
    for (const status of ['solved', 'closed']) {
      await ws.run('UPDATE tickets SET status = ?2 WHERE workspace_id = ?1 AND id = ?3', status, t.id);
      const r = await post(token, { ...q, body: 'is it closed?', portal_link: true });
      expect(r.json).toMatchObject({ action: 'exists', ticket: c.json.ticket, status });
      linkPath(r.json.portal_url);
      expect((await ticketByNumber(ws, c.json.ticket))!.status).toBe(status);
    }
    expect((await rows('SELECT 1 FROM messages WHERE ticket_id = ?1', t.id)).length).toBe(1);

    // Another workspace's token sees nothing of it.
    const other = await setup();
    expect((await post(other.token, q)).json).toEqual({ action: 'ignored' });
  });

  it('reopen: false keeps a solved ticket solved; a normal message reopens it', async () => {
    const { ws, token } = await setup();
    const c = await post(token, { name: 'Lee', subject: 'Empty box', body: 'It was empty', conversation_id: 89, account_id: 2 });
    const t = (await ticketByNumber(ws, c.json.ticket))!;
    const evt = (content: string, extra = {}) => ({ event: 'message_created', message_type: 'incoming', content, append_only: true, ...extra,
      conversation: { id: 89, meta: { sender: { name: 'Lee' } } }, sender: { name: 'Lee', type: 'contact' }, account: { id: 2 } });
    await ws.run("UPDATE tickets SET status = 'solved' WHERE workspace_id = ?1 AND id = ?2", t.id);
    expect((await post(token, evt('ok', { reopen: false }))).json).toMatchObject({ action: 'appended', status: 'solved' });
    expect((await ticketByNumber(ws, c.json.ticket))!.status).toBe('solved');
    expect((await rows("SELECT 1 FROM messages WHERE ticket_id = ?1 AND body_text = 'ok'", t.id)).length).toBe(1);
    // A snoozed ticket keeps its wake-up time, or it would stay pending for good.
    await ws.run("UPDATE tickets SET status = 'pending', snoozed_until = 9999999999999 WHERE workspace_id = ?1 AND id = ?2", t.id);
    expect((await post(token, evt('thanks', { reopen: false }))).json).toMatchObject({ status: 'pending' });
    expect(await rows('SELECT status, snoozed_until FROM tickets WHERE id = ?1', t.id)).toEqual([{ status: 'pending', snoozed_until: 9999999999999 }]);
    expect((await post(token, evt('it is still empty'))).json).toMatchObject({ action: 'appended', status: 'open' });
    expect((await ticketByNumber(ws, c.json.ticket))!.status).toBe('open');
  });
});
