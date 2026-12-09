import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound } from '../src/channels/email';
import { makeWorkspace, type TestWorkspace } from './helpers';

async function newTicket(w: TestWorkspace, subject: string, email = 'req@example.com'): Promise<number> {
  const res = await w.browser.post('/tickets/new', { email, subject, body: `${subject} body`, priority: 'normal', tags: subject.toLowerCase().replace(/\W+/g, '-') });
  expect(res.status).toBe(303);
  return Number(res.headers.get('Location')!.split('/').pop());
}

const row = (w: TestWorkspace, n: number) =>
  env.DB.prepare('SELECT id, status FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ id: string; status: string }>();

describe('merge', () => {
  it('moves messages and tags into the target and closes the source', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, 'Source ticket');
    const b = await newTicket(w, 'Target ticket');
    await w.browser.post(`/tickets/${a}/messages`, { body: 'follow-up on source', kind: 'note' });

    const res = await w.browser.post(`/tickets/${a}/merge`, { into: `#${b}` });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/tickets/${b}?merged=${a}`);

    const target = await (await w.browser.get(`/tickets/${b}`)).text();
    expect(target).toContain('Source ticket body');
    expect(target).toContain('follow-up on source');
    expect(target).toContain(`Ticket #${a}`);
    expect(target).toContain('Merged in');

    expect((await row(w, a))!.status).toBe('closed');
    const tags = await env.DB.prepare('SELECT tag FROM ticket_tags WHERE workspace_id = ?1 AND ticket_id = ?2').bind(w.workspaceId, (await row(w, b))!.id).all<{ tag: string }>();
    expect(tags.results.map((t) => t.tag)).toContain('source-ticket');

    // Cannot merge twice or into itself.
    expect((await w.browser.post(`/tickets/${a}/merge`, { into: String(b) })).status).toBe(400);
    expect((await w.browser.post(`/tickets/${b}/merge`, { into: String(b) })).status).toBe(400);
  });

  it('routes email replies for the merged ticket to the survivor', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, 'Old thread', 'mailer@example.com');
    const b = await newTicket(w, 'New thread', 'mailer@example.com');
    await w.browser.post(`/tickets/${a}/merge`, { into: String(b) });
    const raw = `From: mailer@example.com\r\nTo: ${w.slug}@example.com\r\nSubject: Re: [#${a}] Old thread\r\nMessage-ID: <merge-test-${a}@example.com>\r\n\r\nStill broken.\r\n`;
    const r = await handleInbound({ env, waitUntil: () => {}, origin: 'https://desk.test' }, { from: 'mailer@example.com', to: `${w.slug}@example.com`, raw });
    expect(r).toEqual({ action: 'appended', ticket: b });
  });

  it('cannot merge across workspaces', async () => {
    const w1 = await makeWorkspace();
    const w2 = await makeWorkspace();
    const a = await newTicket(w1, 'Mine');
    const other = await newTicket(w2, 'Theirs');
    // #other in w1's numbering either doesn't exist or is w1's own ticket; never w2's.
    await w1.browser.post(`/tickets/${a}/merge`, { into: String(other + 1000) });
    expect((await row(w2, other))!.status).toBe('new');
    const msgs = await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1').bind(w2.workspaceId).first<{ n: number }>();
    expect(msgs!.n).toBe(1);
  });
});

describe('duplicate hint', () => {
  it('suggests merging an open ticket from the same requester', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, 'Printer broken', 'dup@example.com');
    const b = await newTicket(w, 'Printer still broken', 'dup@example.com');
    const other = await newTicket(w, 'Unrelated', 'someone@example.com');
    const page = await (await w.browser.get(`/tickets/${b}`)).text();
    expect(page).toContain('Possible duplicate');
    expect(page).toContain(`Merge into #${a}`);
    expect(page).not.toContain(`Merge into #${other}`);
    // Once linked (or merged) the hint goes away.
    await w.browser.post(`/tickets/${b}/link`, { other: String(a) });
    expect(await (await w.browser.get(`/tickets/${b}`)).text()).not.toContain('Possible duplicate');
  });
});

describe('split', () => {
  it('turns a message into a new linked ticket', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, 'Two problems');
    await w.browser.post(`/tickets/${a}/messages`, { body: 'Also my printer is broken', kind: 'reply' });
    const id = (await row(w, a))!.id;
    const msg = await env.DB.prepare("SELECT id FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND body_text LIKE 'Also my printer%'").bind(w.workspaceId, id).first<{ id: string }>();
    const res = await w.browser.post(`/tickets/${a}/split/${msg!.id}`);
    expect(res.status).toBe(303);
    const n = Number(res.headers.get('Location')!.split('/').pop());
    expect(n).toBeGreaterThan(a);
    const created = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(created).toContain('Also my printer is broken');
    expect(created).toContain(`(split from #${a})`);
    expect(created).toContain('Split from');
    const orig = await (await w.browser.get(`/tickets/${a}`)).text();
    expect(orig).not.toContain('Also my printer is broken');
    expect(orig).toContain(`split out into #${n}`);
  });

  it('refuses to split the only message', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, 'Lonely');
    const msg = await env.DB.prepare('SELECT id FROM messages WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>();
    expect((await w.browser.post(`/tickets/${a}/split/${msg!.id}`)).status).toBe(400);
  });
});

describe('related links', () => {
  it('links and unlinks tickets both ways', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, 'Alpha');
    const b = await newTicket(w, 'Beta');
    expect((await w.browser.post(`/tickets/${a}/link`, { other: `#${b}` })).status).toBe(303);
    expect(await (await w.browser.get(`/tickets/${b}`)).text()).toContain(`#${a} Alpha`);
    // Linking again is a no-op.
    await w.browser.post(`/tickets/${b}/link`, { other: String(a) });
    const links = await env.DB.prepare('SELECT id FROM ticket_links WHERE workspace_id = ?1').bind(w.workspaceId).all<{ id: string }>();
    expect(links.results.length).toBe(1);
    expect((await w.browser.post(`/tickets/${b}/unlink/${links.results[0]!.id}`)).status).toBe(303);
    expect(await (await w.browser.get(`/tickets/${a}`)).text()).toContain('No linked tickets');
    expect((await w.browser.post(`/tickets/${a}/link`, { other: 'abc' })).status).toBe(400);
  });
});
