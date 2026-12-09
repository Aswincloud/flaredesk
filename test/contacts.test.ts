import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { inviteAgent, makeWorkspace } from './helpers';

describe('organizations', () => {
  it('groups people by email domain, existing and new, and shows their tickets', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'ann@acme.test', subject: 'Acme before', body: 'x', priority: 'normal' });
    const res = await w.browser.post('/contacts/orgs', { name: 'Acme Inc', domain: '@ACME.test' });
    expect(res.status).toBe(303);
    const orgUrl = res.headers.get('Location')!;
    await w.browser.post('/tickets/new', { email: 'bob@acme.test', subject: 'Acme after', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'zed@other.test', subject: 'Not acme', body: 'x', priority: 'normal' });
    const page = await (await w.browser.get(orgUrl)).text();
    expect(page).toContain('Acme before');
    expect(page).toContain('Acme after');
    expect(page).not.toContain('Not acme');
    expect(await (await w.browser.get('/contacts/orgs')).text()).toMatch(/Acme Inc<\/a><\/td><td class="hide-sm muted">acme.test<\/td><td>2<\/td><td>2<\/td>/);
    expect(await (await w.browser.get('/contacts')).text()).toContain('>Acme Inc</a>');
    const tn = (await env.DB.prepare("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Acme after'").bind(w.workspaceId).first<{ number: number }>())!.number;
    expect(await (await w.browser.get(`/tickets/${tn}`)).text()).toMatch(/class="badge" href="\/contacts\/orgs\/[0-9a-f-]+">Acme Inc</);

    // Freemail domains and duplicates are refused.
    expect((await w.browser.post('/contacts/orgs', { name: 'Gmail', domain: 'gmail.com' })).headers.get('Location')).toBe('/contacts/orgs?error=freemail');
    expect((await w.browser.post('/contacts/orgs', { name: 'Acme Inc' })).headers.get('Location')).toBe('/contacts/orgs?error=exists');
  });

  it('keeps organizations per workspace', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const res = await a.browser.post('/contacts/orgs', { name: 'Private Org', domain: 'private.test' });
    const id = res.headers.get('Location')!.split('/').pop()!;
    expect((await b.browser.get(`/contacts/orgs/${id}`)).status).toBe(404);
    expect((await b.browser.post(`/contacts/orgs/${id}/delete`)).status).toBe(404);
    // B's contact on that domain is not pulled into A's org, and can't be assigned to it.
    await b.browser.post('/tickets/new', { email: 'p@private.test', subject: 'B', body: 'x', priority: 'normal' });
    const contact = (await env.DB.prepare('SELECT id, organization_id FROM contacts WHERE workspace_id = ?1').bind(b.workspaceId).first<{ id: string; organization_id: string | null }>())!;
    expect(contact.organization_id).toBeNull();
    expect((await b.browser.post(`/contacts/${contact.id}`, { name: 'x', organization: id })).status).toBe(400);
  });
});

describe('contacts', () => {
  it('lists, searches and edits requesters', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'zoe@example.com', name: 'Zoe Zed', subject: 'Z1', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'yan@example.com', name: 'Yan Why', subject: 'Y1', body: 'x', priority: 'normal' });
    const list = await (await w.browser.get('/contacts')).text();
    expect(list).toContain('Zoe Zed');
    expect(list).toContain('Yan Why');
    const search = await (await w.browser.get('/contacts?q=zoe')).text();
    expect(search).toContain('Zoe Zed');
    expect(search).not.toContain('Yan Why');

    const id = (await env.DB.prepare("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'zoe@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    const page = await (await w.browser.get(`/contacts/${id}`)).text();
    expect(page).toContain('Z1');
    expect((await w.browser.post(`/contacts/${id}`, { name: 'Zoe Renamed', phone: '+1 555' })).status).toBe(303);
    expect(await (await w.browser.get(`/contacts/${id}`)).text()).toContain('Zoe Renamed');
  });

  it('exports a requester’s data without internal notes', async () => {
    const w = await makeWorkspace();
    const t = await w.browser.post('/tickets/new', { email: 'gdpr@example.com', subject: 'My data', body: 'hello', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    await w.browser.post(`/tickets/${n}/messages`, { body: 'internal gossip', kind: 'note' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'public answer', kind: 'reply' });
    const id = (await env.DB.prepare("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'gdpr@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    const res = await w.browser.get(`/contacts/${id}/export`);
    expect(res.headers.get('Content-Disposition')).toContain('attachment');
    const data = (await res.json()) as { contact: { email: string }; tickets: { messages: { body: string }[] }[] };
    expect(data.contact.email).toBe('gdpr@example.com');
    const bodies = data.tickets[0]!.messages.map((m) => m.body);
    expect(bodies).toEqual(['hello', 'public answer']);
  });

  it('erases a contact with all their tickets (admins only)', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'erase-agent@example.com');
    const t = await w.browser.post('/tickets/new', { email: 'forget@example.com', subject: 'Forget me', body: 'please', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Sure', kind: 'reply' });
    await w.browser.post('/tickets/new', { email: 'keep@example.com', subject: 'Keep me', body: 'x', priority: 'normal' });
    const id = (await env.DB.prepare("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'forget@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;

    expect((await agent.post(`/contacts/${id}/erase`, { confirm: 'ERASE' })).status).toBe(403);
    expect((await w.browser.post(`/contacts/${id}/erase`, { confirm: 'nope' })).status).toBe(400);
    const res = await w.browser.post(`/contacts/${id}/erase`, { confirm: 'ERASE' });
    expect(res.headers.get('Location')).toBe('/contacts?erased=1');

    const left = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM contacts WHERE workspace_id = ?1 AND email = 'forget@example.com') AS c,
              (SELECT COUNT(*) FROM tickets WHERE workspace_id = ?1) AS t,
              (SELECT COUNT(*) FROM messages WHERE workspace_id = ?1 AND body_text IN ('please', 'Sure')) AS m,
              (SELECT COUNT(*) FROM outbox WHERE workspace_id = ?1 AND to_addr = 'forget@example.com') AS o`,
    )
      .bind(w.workspaceId)
      .first();
    expect(left).toEqual({ c: 0, t: 1, m: 0, o: 0 });
  });

  it('keeps internal notes on a contact and shows them on their tickets', async () => {
    const w = await makeWorkspace();
    const t = await w.browser.post('/tickets/new', { email: 'vip@example.com', subject: 'Notes', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    const id = (await env.DB.prepare("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'vip@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post(`/contacts/${id}`, { name: 'VIP', notes: 'Prefers phone calls <b>always</b>' });
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('Prefers phone calls &lt;b&gt;always&lt;/b&gt;');
  });

  it('merges a duplicate contact into another', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'pat.home@example.com', name: 'Pat', subject: 'From home', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'pat@work.test', subject: 'From work', body: 'x', priority: 'normal' });
    const ids = Object.fromEntries(
      (await env.DB.prepare('SELECT id, email FROM contacts WHERE workspace_id = ?1').bind(w.workspaceId).all<{ id: string; email: string }>()).results.map((r) => [r.email, r.id]),
    );
    expect((await w.browser.post(`/contacts/${ids['pat.home@example.com']}/merge`, { into: 'nobody@x.test' })).status).toBe(400);
    const res = await w.browser.post(`/contacts/${ids['pat.home@example.com']}/merge`, { into: 'pat@work.test' });
    expect(res.headers.get('Location')).toBe(`/contacts/${ids['pat@work.test']}?saved=1`);
    const page = await (await w.browser.get(`/contacts/${ids['pat@work.test']}`)).text();
    expect(page).toContain('From home');
    expect(page).toContain('From work');
    expect(page).toContain('value="Pat"'); // name carried over
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1 AND email = 'pat.home@example.com'").bind(w.workspaceId).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it('isolates contacts between workspaces', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/tickets/new', { email: 'private@example.com', name: 'Private Person', subject: 'x', body: 'x', priority: 'normal' });
    const id = (await env.DB.prepare('SELECT id FROM contacts WHERE workspace_id = ?1').bind(a.workspaceId).first<{ id: string }>())!.id;
    expect((await b.browser.get(`/contacts/${id}`)).status).toBe(404);
    expect((await b.browser.get(`/contacts/${id}/export`)).status).toBe(404);
    expect((await b.browser.post(`/contacts/${id}/erase`, { confirm: 'ERASE' })).status).toBe(404);
    expect((await b.browser.post(`/contacts/${id}`, { name: 'x' })).status).toBe(404);
    expect(await (await b.browser.get('/contacts?q=private')).text()).not.toContain('Private Person');
  });
});
