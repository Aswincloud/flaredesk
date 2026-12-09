import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound, parseForward } from '../src/channels/email';
import { makeWorkspace } from './helpers';

const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };

describe('forwarded emails', () => {
  it('parses Gmail and Outlook style forwards', () => {
    const gmail = parseForward('Fwd: Broken invoice', 'FYI\n\n---------- Forwarded message ---------\nFrom: Jane Roe <jane@cust.test>\nDate: Mon, 5 Jan 2026\nSubject: Broken invoice\nTo: me@corp.test\n\nMy invoice total is wrong.\nThanks, Jane');
    expect(gmail).toEqual({ from: 'jane@cust.test', name: 'Jane Roe', subject: 'Broken invoice', body: 'My invoice total is wrong.\nThanks, Jane' });
    const outlook = parseForward('FW: Help', '-----Original Message-----\nFrom: bob@cust.test\nSent: Monday\nSubject: Help please\n\nIt is down.');
    expect(outlook?.from).toBe('bob@cust.test');
    expect(outlook?.subject).toBe('Help please');
    expect(parseForward('Re: Hello', 'From: x@y.test\n\nhi')).toBeNull();
    expect(parseForward('Fwd: no sender', 'just text')).toBeNull();
    expect(parseForward('FW: old outlook', '-----Original Message-----\nFrom: John Smith [mailto:john@x.test]\nSubject: Hi\n\nBody')?.from).toBe('john@x.test');
  });

  it("opens the ticket for the original sender when a teammate forwards", async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const raw =
      `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=pass header.from=example.com\r\n` +
      `From: ${w.email}\r\nTo: ${to}\r\nSubject: Fwd: Refund please\r\nMessage-ID: <fwd1@corp.test>\r\n\r\n` +
      `Can someone handle this?\r\n\r\n---------- Forwarded message ---------\r\nFrom: Kim Customer <kim@cust.test>\r\nSubject: Refund please\r\n\r\nI want my money back.\r\n`;
    const r = await handleInbound(deps, { from: w.email, to, raw });
    expect(r.action).toBe('created');
    const t = await env.DB.prepare(
      'SELECT t.subject, c.email FROM tickets t JOIN contacts c ON c.id = t.contact_id WHERE t.workspace_id = ?1 AND t.number = ?2',
    )
      .bind(w.workspaceId, r.ticket)
      .first();
    expect(t).toEqual({ subject: 'Refund please', email: 'kim@cust.test' });
    const page = await (await w.browser.get(`/tickets/${r.ticket}`)).text();
    expect(page).toContain('I want my money back.');
    expect(page).toContain('Forwarded by');
    // No acknowledgement goes to the customer for a forward.
    const ack = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND to_addr = 'kim@cust.test'").bind(w.workspaceId).first<{ n: number }>();
    expect(ack!.n).toBe(0);
  });

  it('does not trust a forward without authentication results (spoofed From)', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const raw =
      `From: ${w.email}\r\nTo: ${to}\r\nSubject: Fwd: Change my email\r\nMessage-ID: <spoof1@evil.test>\r\n\r\n` +
      `---------- Forwarded message ---------\r\nFrom: Big Customer <ceo@client.test>\r\n\r\nPlease change my email.\r\n`;
    const r = await handleInbound(deps, { from: 'attacker@evil.test', to, raw });
    const t = await env.DB.prepare('SELECT c.email FROM tickets t JOIN contacts c ON c.id = t.contact_id WHERE t.workspace_id = ?1 AND t.number = ?2').bind(w.workspaceId, r.ticket).first<{ email: string }>();
    expect(t!.email).not.toBe('ceo@client.test');
  });
});

describe('side conversations', () => {
  it('emails a third party and files their reply as an internal note', async () => {
    const w = await makeWorkspace();
    const t = await w.browser.post('/tickets/new', { email: 'cust@example.com', subject: 'Shipping delay', body: 'Where is my parcel?', priority: 'normal' });
    const n = Number(t.headers.get('Location')!.split('/').pop());
    expect((await w.browser.post(`/tickets/${n}/side`, { to: 'not-an-email', body: 'x' })).status).toBe(400);
    expect((await w.browser.post(`/tickets/${n}/side`, { to: 'ops@carrier.test', body: 'Can you trace parcel 123?' })).status).toBe(303);
    const out = await env.DB.prepare("SELECT body_text, headers FROM outbox WHERE workspace_id = ?1 AND to_addr = 'ops@carrier.test'").bind(w.workspaceId).first<{ body_text: string; headers: string }>();
    expect(out!.body_text).toContain('Can you trace parcel 123?');
    const replyTo = JSON.parse(out!.headers)['Reply-To'] as string;
    expect(replyTo).toMatch(new RegExp(`^${w.slug}\\+side-[a-z0-9]{16,}@example\\.com$`));

    const raw = `From: Ops <ops@carrier.test>\r\nTo: ${replyTo}\r\nSubject: Re: [#${n}] Shipping delay\r\nMessage-ID: <side1@carrier.test>\r\n\r\nIt is in the depot, out tomorrow.\r\n`;
    const r = await handleInbound(deps, { from: 'ops@carrier.test', to: replyTo, raw });
    expect(r).toEqual({ action: 'appended', ticket: n });
    const msg = await env.DB.prepare("SELECT public, body_text FROM messages WHERE workspace_id = ?1 AND body_text LIKE 'Reply from%'").bind(w.workspaceId).first<{ public: number; body_text: string }>();
    expect(msg!.public).toBe(0);
    expect(msg!.body_text).toContain('It is in the depot');
    // The agent who asked is told.
    const note = await env.DB.prepare("SELECT text FROM notifications WHERE workspace_id = ?1 AND text LIKE 'Third-party reply on%'").bind(w.workspaceId).first<{ text: string }>();
    expect(note).not.toBeNull();
    // A reply sent to the main address but threaded to our side email still lands as a note.
    const token = /side-([a-z0-9]+)@/.exec(replyTo)![1];
    const viaFrom = `From: ops@carrier.test\r\nTo: ${w.slug}@example.com\r\nSubject: Re: [#${n}] Shipping delay\r\nIn-Reply-To: <side-${token}@example.com>\r\nMessage-ID: <side3@carrier.test>\r\n\r\nUpdate: delivered.\r\n`;
    const r2 = await handleInbound(deps, { from: 'ops@carrier.test', to: `${w.slug}@example.com`, raw: viaFrom });
    expect(r2).toEqual({ action: 'appended', ticket: n });
    // The requester's portal never shows it; a forged token is rejected.
    const bad = await handleInbound(deps, { from: 'x@evil.test', to: `${w.slug}+side-aaaaaaaaaaaaaaaaaaaa@example.com`, raw: raw.replace('side1', 'side2') });
    expect(bad.action).toBe('rejected');
  });
});

describe('CC', () => {
  it('keeps CCs from inbound mail and copies them on public replies without the portal link', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    // CCs are only trusted from an authenticated sender (see test/hardening.test.ts).
    const raw =
      `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=customer.test; dmarc=pass header.from=customer.test\r\n` +
      `From: Req <req@customer.test>\r\nTo: ${to}, boss@customer.test\r\nCc: Pat <pat@customer.test>, ${w.slug}+9@example.com, ${w.email}\r\n` +
      `Subject: Help\r\nMessage-ID: <cc1@customer.test>\r\n\r\nPlease help\r\n`;
    const r = await handleInbound(deps, { from: 'req@customer.test', to, raw });
    expect(r.action).toBe('created');
    const ccs = await env.DB.prepare('SELECT email FROM ticket_ccs WHERE workspace_id = ?1 ORDER BY email').bind(w.workspaceId).all<{ email: string }>();
    // Our own addresses and teammates are excluded.
    expect(ccs.results.map((x) => x.email)).toEqual(['boss@customer.test', 'pat@customer.test']);

    await w.browser.post(`/tickets/${r.ticket}/messages`, { body: 'On it', kind: 'reply' });
    const mails = await env.DB.prepare('SELECT to_addr, body_text FROM outbox WHERE workspace_id = ?1 AND body_text LIKE ?2').bind(w.workspaceId, 'On it%').all<{ to_addr: string; body_text: string }>();
    const byTo = Object.fromEntries(mails.results.map((m) => [m.to_addr, m.body_text]));
    expect(Object.keys(byTo).sort()).toEqual(['boss@customer.test', 'pat@customer.test', 'req@customer.test']);
    expect(byTo['req@customer.test']).toContain('/p/');
    expect(byTo['pat@customer.test']).not.toContain('/p/');
    expect(byTo['pat@customer.test']).toContain('You are copied on request');
  });

  it('lets agents add and remove CCs, with validation', async () => {
    const w = await makeWorkspace();
    const t = await w.browser.post('/tickets/new', { email: 'main@example.com', subject: 'CC me', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    expect((await w.browser.post(`/tickets/${n}/ccs`, { email: 'extra@example.com' })).status).toBe(303);
    expect((await w.browser.post(`/tickets/${n}/ccs`, { email: 'main@example.com' })).status).toBe(400);
    expect((await w.browser.post(`/tickets/${n}/ccs`, { email: w.email })).status).toBe(400);
    expect((await w.browser.post(`/tickets/${n}/ccs`, { email: 'not-an-email' })).status).toBe(400);
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).toContain('extra@example.com');
    expect((await w.browser.post(`/tickets/${n}/ccs`, { remove: 'extra@example.com' })).status).toBe(303);
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).toContain('Nobody is copied');
  });
});
