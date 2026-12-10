import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound } from '../src/channels/email';
import { MAX_ACKS_PER_HOUR } from '../src/lib/tickets';
import { inviteAgent, makeWorkspace, type TestWorkspace } from './helpers';

// Fifth pass (see docs/security-review.md, #26 onwards).

const deps = { env, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), origin: 'https://desk.test' };

async function count(sql: string, ...p: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...p).first<{ n: number }>())?.n ?? 0;
}

function mail(w: TestWorkspace, from: string, id: string, extra = ''): Promise<{ ticket?: number }> {
  const to = `${w.slug}@example.com`;
  return handleInbound(deps, { from, to, raw: `From: ${from}\r\nTo: ${to}\r\nSubject: Hello\r\nMessage-ID: <${id}>\r\n${extra}\r\nbody\r\n` });
}

const ticketCount = (w: TestWorkspace, n: number) => count('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND number = ?2', w.workspaceId, n);

describe('spam deletion by agents (#26)', () => {
  it('needs an admin once a ticket was split', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, `split-${w.slug}@example.com`);
    const original = (await mail(w, 'c@customer.test', `s1-${w.slug}@customer.test`)).ticket!;
    await w.browser.post(`/tickets/${original}/messages`, { body: 'Our considered answer', kind: 'reply' });
    const reply = await env.DB.prepare("SELECT id FROM messages WHERE workspace_id = ?1 AND body_text = 'Our considered answer'").bind(w.workspaceId).first<{ id: string }>();

    const split = await agent.post(`/tickets/${original}/split/${reply!.id}`, {});
    expect(split.status).toBe(303);
    const piece = Number(split.headers.get('Location')!.split('/').pop());

    for (const n of [piece, original]) {
      expect((await agent.post(`/tickets/${n}/spam`, { block: 'none' })).status).toBe(403);
      expect(await ticketCount(w, n)).toBe(1);
    }
    expect(await count("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text = 'Our considered answer'", w.workspaceId)).toBe(1);
    // Admins still can.
    expect((await w.browser.post(`/tickets/${piece}/spam`, { block: 'none' })).status).toBe(303);
  });

  it('needs an admin once a ticket took in a merge', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, `merge-${w.slug}@example.com`);
    const answered = (await mail(w, 'one@customer.test', `m1-${w.slug}@customer.test`)).ticket!;
    await w.browser.post(`/tickets/${answered}/messages`, { body: 'A reply worth keeping', kind: 'reply' });
    const other = (await mail(w, 'two@customer.test', `m2-${w.slug}@customer.test`)).ticket!;

    expect((await agent.post(`/tickets/${answered}/merge`, { into: String(other) })).status).toBe(303);
    expect((await agent.post(`/tickets/${other}/spam`, { block: 'none' })).status).toBe(403);
    expect(await count("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text = 'A reply worth keeping'", w.workspaceId)).toBe(1);

    // Still so after the emptied source ticket itself is gone (an admin deletes it, or retention does).
    expect((await w.browser.post(`/tickets/${answered}/spam`, { block: 'none' })).status).toBe(303);
    expect(await ticketCount(w, answered)).toBe(0);
    expect((await agent.post(`/tickets/${other}/spam`, { block: 'none' })).status).toBe(403);
    expect(await ticketCount(w, other)).toBe(1);

    // Untouched junk is still an agent's call.
    const junk = (await mail(w, 'junk@customer.test', `m3-${w.slug}@customer.test`)).ticket!;
    expect((await agent.post(`/tickets/${junk}/spam`, { block: 'none' })).status).toBe(303);
  });
});

describe('rule replies to the requester (#27)', () => {
  async function withReplyRule(): Promise<TestWorkspace> {
    const w = await makeWorkspace();
    const res = await w.browser.post('/settings/rules', { name: 'Greeter', event: 'created', action_0: 'send_reply', action_0_text: 'RULE-REPLY thanks for writing', action_1: 'add_tag', action_1_text: 'greeted' });
    expect(res.status).toBe(303);
    return w;
  }
  const replies = (w: TestWorkspace, to: string) => count("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2 AND body_text LIKE 'RULE-REPLY%'", w.workspaceId, to);

  it('are capped per address like acknowledgements, and the tickets are still filed', async () => {
    const w = await withReplyRule();
    const total = MAX_ACKS_PER_HOUR + 3;
    for (let i = 0; i < total; i++) await mail(w, 'victim@third-party.test', `flood-${i}-${w.slug}@x.test`);
    expect(await replies(w, 'victim@third-party.test')).toBe(MAX_ACKS_PER_HOUR);
    expect(await count('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1', w.workspaceId)).toBe(total);
    // The rule's other actions still ran, and the skipped mail is on record.
    expect(await count("SELECT COUNT(*) AS n FROM ticket_tags WHERE workspace_id = ?1 AND tag = 'greeted'", w.workspaceId)).toBe(total);
    expect(await count("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND action = 'rule.reply_skipped'", w.workspaceId)).toBe(3);
    // Someone else is unaffected.
    await mail(w, 'real@customer.test', `ok-${w.slug}@x.test`);
    expect(await replies(w, 'real@customer.test')).toBe(1);
  });

  it('never answer automated mail, and say they are automatic themselves', async () => {
    const w = await withReplyRule();
    await mail(w, 'bot@lists.test', `auto-${w.slug}@x.test`, 'Auto-Submitted: auto-replied\r\n');
    await mail(w, 'news@lists.test', `list-${w.slug}@x.test`, 'List-Id: <news.lists.test>\r\n');
    expect(await replies(w, 'bot@lists.test')).toBe(0);
    expect(await replies(w, 'news@lists.test')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1', w.workspaceId)).toBe(2);

    await mail(w, 'person@customer.test', `human-${w.slug}@x.test`);
    const sent = await env.DB.prepare("SELECT headers FROM outbox WHERE workspace_id = ?1 AND to_addr = 'person@customer.test' AND body_text LIKE 'RULE-REPLY%'").bind(w.workspaceId).first<{ headers: string }>();
    expect(JSON.parse(sent!.headers)['Auto-Submitted']).toBe('auto-replied');
    // An agent's own reply is not marked automatic.
    await w.browser.post('/tickets/3/messages', { body: 'A person wrote this', kind: 'reply' });
    const human = await env.DB.prepare("SELECT headers FROM outbox WHERE workspace_id = ?1 AND body_text LIKE 'A person wrote this%'").bind(w.workspaceId).first<{ headers: string }>();
    expect(JSON.parse(human!.headers)['Auto-Submitted']).toBeUndefined();
  });
});

describe('deleting a ticket deletes its stored copies (#28)', () => {
  it('removes webhook payloads on erasure and scrubs the address from notes and the log', async () => {
    const w = await makeWorkspace();
    for (const events of ['ticket.created', 'message.created', 'ticket.updated']) {
      expect((await w.browser.post('/settings/webhooks', { url: `https://hooks.example.com/${events}`, events })).status).toBeLessThan(400);
    }
    const email = `gone-${w.slug}@customer.test`;
    const mine = (await mail(w, email, `e1-${w.slug}@x.test`)).ticket!;
    const theirs = (await mail(w, 'stays@customer.test', `e2-${w.slug}@x.test`)).ticket!;
    // A near-namesake that must survive the scrub.
    const cousin = `x${email}`;
    await w.browser.post(`/tickets/${theirs}/ccs`, { email });
    await w.browser.post(`/tickets/${theirs}/ccs`, { email: cousin });
    const longer = `${email}.uk`;
    await w.browser.post(`/tickets/${theirs}/ccs`, { email: longer });
    await w.browser.post(`/tickets/${mine}/merge`, { into: String(theirs) });

    const payloads = () => count("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE workspace_id = ?1 AND instr(payload, ?2) > 0", w.workspaceId, email);
    const inNotes = () => count("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND (instr(body_text, ?2) > 0 OR instr(body_html, ?2) > 0)", w.workspaceId, `(${email})`);
    const inLog = () => count("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND detail = ?2", w.workspaceId, `added ${email}`);
    expect(await payloads()).toBeGreaterThan(0);
    expect(await inNotes()).toBe(1);
    expect(await inLog()).toBe(1);
    const others = await count("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE workspace_id = ?1 AND json_extract(payload, '$.data.ticket.number') = ?2", w.workspaceId, theirs);
    expect(others).toBeGreaterThan(0);

    const contact = await env.DB.prepare('SELECT id FROM contacts WHERE workspace_id = ?1 AND email = ?2').bind(w.workspaceId, email).first<{ id: string }>();
    expect((await w.browser.post(`/contacts/${contact!.id}/erase`, { confirm: 'ERASE' })).status).toBe(303);

    expect(await payloads()).toBe(0);
    expect(await inNotes()).toBe(0);
    expect(await inLog()).toBe(0);
    // The other customer's ticket, the note itself and the namesake are untouched; of that
    // ticket's deliveries only the one that quoted the address (the merge note) is gone.
    expect(await ticketCount(w, theirs)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE workspace_id = ?1 AND json_extract(payload, '$.data.ticket.number') = ?2", w.workspaceId, theirs)).toBe(others - 1);
    expect(await count("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text LIKE '%was merged into this ticket%' AND body_text LIKE '%[erased]%'", w.workspaceId)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND detail = ?2', w.workspaceId, `added ${cousin}`)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND detail = ?2', w.workspaceId, `added ${longer}`)).toBe(1);
  });
});

describe('smaller fixes', () => {
  it('does not call a ticket an agent opened an unverified web-form submission', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/tickets/new', { email: 'phoned-in@customer.test', subject: 'Called us', body: 'Taken by phone', priority: 'normal' });
    const n = res.headers.get('Location')!.split('/').pop();
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).not.toContain('Unverified sender');
    // A real web-form ticket still carries the warning, and so does a piece split off it.
    const visitor = await import('./helpers').then((h) => new h.Browser());
    await visitor.post(`/w/${w.slug}/new`, { email: 'typed@customer.test', subject: 'From the form', body: 'first' });
    expect(await (await w.browser.get('/tickets/2')).text()).toContain('Unverified sender');
    await w.browser.post('/tickets/2/messages', { body: 'a note to split', kind: 'note' });
    const note = await env.DB.prepare("SELECT id FROM messages WHERE workspace_id = ?1 AND body_text = 'a note to split'").bind(w.workspaceId).first<{ id: string }>();
    const split = await w.browser.post(`/tickets/2/split/${note!.id}`, {});
    expect(await (await w.browser.get(split.headers.get('Location')!)).text()).toContain('Unverified sender');
    // ...while a piece split off the agent's ticket stays clean.
    await w.browser.post(`/tickets/${n}/messages`, { body: 'another note', kind: 'note' });
    const note2 = await env.DB.prepare("SELECT id FROM messages WHERE workspace_id = ?1 AND body_text = 'another note'").bind(w.workspaceId).first<{ id: string }>();
    const split2 = await w.browser.post(`/tickets/${n}/split/${note2!.id}`, {});
    expect(await (await w.browser.get(split2.headers.get('Location')!)).text()).not.toContain('Unverified sender');
  });

  it('does not schedule a delayed survey for a requester without an email address', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings', { name: 'D', slug: w.slug, auto_close_days: '0', csat_enabled: '1', csat_delay_hours: '24' });
    const { createTicket, updateTicket } = await import('../src/lib/tickets');
    const { scoped } = await import('../src/lib/db');
    const ws = scoped(env.DB, w.workspaceId);
    const row = (await ws.first<import('../src/lib/context').WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1'))!;
    const { ticket } = await createTicket(deps, ws, row, { subject: 'Chat', body: 'hi', channel: 'chatwoot', contact: { name: 'No Mail', phone: '+10000000' }, actor: { type: 'api', name: 'Chatwoot' } });
    await updateTicket(deps, ws, row, ticket, { status: 'solved' }, { type: 'api', name: 'x' });
    expect(await count('SELECT COUNT(*) AS n FROM csat_ratings WHERE workspace_id = ?1', w.workspaceId)).toBe(0);
  });

  it('does not let an import assign tickets to a collaborator', async () => {
    const w = await makeWorkspace();
    const collab = `collab-${w.slug}@example.com`;
    await inviteAgent(w, collab, 'collaborator');
    const { importWorkspace } = await import('../src/lib/transfer');
    const { scoped } = await import('../src/lib/db');
    const doc = {
      format: 'flaredesk-export',
      version: 1,
      tickets: [
        { subject: 'For the collaborator', requester_email: 'r@customer.test', assignee_email: collab, messages: [] },
        { subject: 'For the owner', requester_email: 'r@customer.test', assignee_email: w.email, messages: [] },
      ],
    };
    const r = await importWorkspace(scoped(env.DB, w.workspaceId), doc, { type: 'system', name: 'test' });
    expect(typeof r).not.toBe('string');
    const rows = (await env.DB.prepare('SELECT subject, assignee_id FROM tickets WHERE workspace_id = ?1 ORDER BY number').bind(w.workspaceId).all<{ subject: string; assignee_id: string | null }>()).results;
    expect(rows).toEqual([
      { subject: 'For the collaborator', assignee_id: null },
      { subject: 'For the owner', assignee_id: w.userId },
    ]);
  });
});
