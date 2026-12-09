import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

async function rows<T>(sql: string, ...p: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...p).all<T>()).results;
}

function portalLink(html: string): string {
  const m = /https:\/\/desk\.test(\/p\/[A-Za-z0-9_-]+)/.exec(html);
  if (!m) throw new Error('no portal link in: ' + html.slice(0, 500));
  return m[1]!;
}

describe('public web form', () => {
  it('creates a ticket, acknowledges by email and shows a ticket-only portal link', async () => {
    const w = await makeWorkspace();
    const visitor = new Browser();
    expect((await visitor.get(`/w/${w.slug}/new`)).status).toBe(200);
    const res = await visitor.post(`/w/${w.slug}/new`, { name: 'Hank', email: 'hank@example.com', subject: 'Broken widget', body: 'It wobbles', website: '' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Your request number is');
    const link = portalLink(html);

    const t = (await rows<{ id: string; number: number; channel: string }>("SELECT * FROM tickets WHERE workspace_id = ?1 AND subject = 'Broken widget'", w.workspaceId))[0]!;
    expect(t.channel).toBe('web');
    const ack = await rows<{ body_text: string }>("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'hank@example.com'", w.workspaceId);
    expect(ack).toHaveLength(1);

    // On-screen link goes straight to this ticket.
    const open = await visitor.get(link);
    expect(open.status).toBe(303);
    expect(open.headers.get('Location')).toBe(`${link}/t/${t.number}`);
    const page = await (await visitor.get(`${link}/t/${t.number}`)).text();
    expect(page).toContain('It wobbles');
  });

  it('lets the requester mark the request resolved from the portal', async () => {
    const w = await makeWorkspace();
    const visitor = new Browser();
    await visitor.get(`/w/${w.slug}/new`);
    const html = await (await visitor.post(`/w/${w.slug}/new`, { name: 'Res', email: 'res@example.com', subject: 'Resolve me', body: 'x' })).text();
    const link = portalLink(html);
    const t = (await rows<{ number: number }>("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Resolve me'", w.workspaceId))[0]!;
    expect(await (await visitor.get(`${link}/t/${t.number}`)).text()).toContain('My issue is resolved');
    const res = await visitor.post(`${link}/t/${t.number}/solve`);
    expect(res.headers.get('Location')).toBe(`${link}/t/${t.number}?solved=1`);
    expect(await (await visitor.get(`${link}/t/${t.number}?solved=1`)).text()).toContain('marked this request as resolved');
    const row = (await rows<{ status: string }>("SELECT status FROM tickets WHERE workspace_id = ?1 AND subject = 'Resolve me'", w.workspaceId))[0]!;
    expect(row.status).toBe('solved');
    // No survey for a ticket the requester closed themselves.
    expect(await rows("SELECT id FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'How did we do?%'", w.workspaceId)).toHaveLength(0);
  });

  it('silently drops honeypot submissions and rate limits', async () => {
    const w = await makeWorkspace();
    const bot = new Browser();
    const res = await bot.post(`/w/${w.slug}/new`, { email: 'bot@example.com', subject: 'spam', body: 'spam', website: 'http://spam.example' });
    expect(res.status).toBe(200);
    expect(await rows("SELECT * FROM tickets WHERE workspace_id = ?1 AND subject = 'spam'", w.workspaceId)).toHaveLength(0);
    let last = 0;
    for (let i = 0; i < 6; i++) last = (await bot.post(`/w/${w.slug}/new`, { email: 'x@example.com', subject: 's' + i, body: 'b' })).status;
    expect(last).toBe(429);
  });

  it('404s for unknown workspaces', async () => {
    expect((await new Browser().get('/w/does-not-exist/new')).status).toBe(404);
  });
});

describe('customer portal', () => {
  it('shows only public messages, accepts replies and reopens the ticket', async () => {
    const w = await makeWorkspace();
    const visitor = new Browser();
    await visitor.post(`/w/${w.slug}/new`, { name: 'Ivy', email: 'ivy@example.com', subject: 'Order late', body: 'Where is it?' });
    const ack = (await rows<{ body_text: string }>("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'ivy@example.com'", w.workspaceId))[0]!;
    const full = portalLink(ack.body_text);
    const t = (await rows<{ number: number }>("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Order late'", w.workspaceId))[0]!;

    await w.browser.post(`/tickets/${t.number}/messages`, { kind: 'note', body: 'Customer is grumpy', files: new File(['internal'], 'internal.txt', { type: 'text/plain' }) });
    await w.browser.post(`/tickets/${t.number}/messages`, { kind: 'reply', body: 'Shipped today', status: 'solved' });

    const home = await (await visitor.get(full)).text();
    expect(home).toContain('Order late');
    const page = await (await visitor.get(`${full}/t/${t.number}`)).text();
    expect(page).toContain('Shipped today');
    expect(page).not.toContain('Customer is grumpy');
    expect(page).not.toContain('internal.txt');
    const internalId = (await rows<{ id: string }>("SELECT id FROM attachments WHERE workspace_id = ?1 AND filename = 'internal.txt'", w.workspaceId))[0]!.id;
    expect((await visitor.get(`${full}/a/${internalId}`)).status).toBe(404);

    const reply = await visitor.post(`${full}/t/${t.number}/reply`, { body: 'Not here yet' });
    expect(reply.status).toBe(303);
    const st = (await rows<{ status: string }>('SELECT status FROM tickets WHERE workspace_id = ?1 AND number = ?2', w.workspaceId, t.number))[0]!;
    expect(st.status).toBe('open');
  });

  it("never shows another contact's or workspace's tickets", async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const v = new Browser();
    await v.post(`/w/${a.slug}/new`, { email: 'jill@example.com', subject: 'Jill ticket', body: 'x' });
    await v.post(`/w/${a.slug}/new`, { email: 'kate@example.com', subject: 'Kate ticket', body: 'x' });
    await v.post(`/w/${b.slug}/new`, { email: 'jill@example.com', subject: 'Jill at B', body: 'x' });
    const ack = (await rows<{ body_text: string }>("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'jill@example.com'", a.workspaceId))[0]!;
    const link = portalLink(ack.body_text);
    const home = await (await v.get(link)).text();
    expect(home).toContain('Jill ticket');
    expect(home).not.toContain('Kate ticket');
    expect(home).not.toContain('Jill at B');
    const kate = (await rows<{ number: number }>("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Kate ticket'", a.workspaceId))[0]!;
    expect((await v.get(`${link}/t/${kate.number}`)).status).toBe(404);
    expect((await v.post(`${link}/t/${kate.number}/reply`, { body: 'hi' })).status).toBe(404);
    expect((await v.get('/p/not-a-real-token')).status).toBe(404);
  });

  it('emails a fresh link on request without revealing whether the address is known', async () => {
    const w = await makeWorkspace();
    const v = new Browser();
    await v.post(`/w/${w.slug}/new`, { email: 'leo@example.com', subject: 'Hi', body: 'x' });
    const known = await (await v.post(`/w/${w.slug}/portal`, { email: 'leo@example.com' })).text();
    const unknown = await (await v.post(`/w/${w.slug}/portal`, { email: 'nobody@example.com' })).text();
    expect(known).toContain('a link is on its way');
    expect(unknown).toContain('a link is on its way');
    const mails = await rows("SELECT * FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'Your requests at%'", w.workspaceId);
    expect(mails).toHaveLength(1);
  });

  it('lets a signed-in customer open a new request, but not from a single-ticket link', async () => {
    const w = await makeWorkspace();
    const v = new Browser();
    const done = await (await v.post(`/w/${w.slug}/new`, { name: 'Mia', email: 'mia@example.com', subject: 'First', body: 'x' })).text();
    const ticketOnly = portalLink(done);
    // Anyone can type an address into the web form, so its link can't open tickets as that person.
    expect((await v.get(`${ticketOnly}/new`)).status).toBe(404);
    expect((await v.post(`${ticketOnly}/new`, { subject: 'Sneaky', body: 'x' })).status).toBe(404);

    await v.post(`/w/${w.slug}/portal`, { email: 'mia@example.com' });
    const mail = (await rows<{ body_text: string }>("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'Your requests at%'", w.workspaceId))[0]!;
    const full = portalLink(mail.body_text);
    expect(await (await v.get(full)).text()).toContain(`${full}/new`);
    const form = await (await v.get(`${full}/new`)).text();
    expect(form).toContain('From mia@example.com');
    expect(form).not.toContain('name="email"');

    expect((await v.post(`${full}/new`, { subject: '', body: 'x' })).status).toBe(400);
    const res = await v.post(`${full}/new`, { subject: 'Second issue', body: 'Another problem', email: 'someone-else@example.com' });
    expect(res.status).toBe(303);
    const t = (await rows<{ number: number; channel: string; email: string }>(
      "SELECT t.number, t.channel, c.email FROM tickets t JOIN contacts c ON c.id = t.contact_id WHERE t.workspace_id = ?1 AND t.subject = 'Second issue'",
      w.workspaceId,
    ))[0]!;
    // Always the signed-in customer, whatever the form says.
    expect(t).toEqual({ number: t.number, channel: 'web', email: 'mia@example.com' });
    expect(res.headers.get('Location')).toBe(`${full}/t/${t.number}`);
    expect((await v.get(`${full}/t/${t.number}`)).status).toBe(200);
    expect(await rows("SELECT * FROM tickets WHERE workspace_id = ?1 AND subject = 'Sneaky'", w.workspaceId)).toHaveLength(0);
  });
});
