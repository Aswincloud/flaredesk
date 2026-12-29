import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound } from '../src/channels/email';
import type { Deps } from '../src/lib/context';
import { runCron } from '../src/lib/cron';
import { scoped } from '../src/lib/db';
import { localMorning } from '../src/lib/hours';
import { mentionedMembers, mentionHandle } from '../src/lib/notify';
import { createOrg } from '../src/lib/orgs';
import { blockRefusal, isBlocked } from '../src/lib/blocklist';
import { createPortalToken } from '../src/lib/portal';
import { validateRule } from '../src/lib/rules';
import { snoozeUntil } from '../src/lib/snooze';
import { MAX_ATTACHMENT_BYTES } from '../src/lib/tickets';
import { Browser, makeWorkspace, uniq, type TestWorkspace } from './helpers';

// Nightly review 2026-12-28: one block per fix; each test fails on the previous code.

const deps: Deps = { env, waitUntil: (p) => void p.catch(() => {}), origin: 'https://desk.test' };

const tooBig = () => new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], 'huge.bin', { type: 'application/octet-stream' });

async function newTicket(w: TestWorkspace, fields: Record<string, string> = {}): Promise<number> {
  const res = await w.browser.post('/tickets/new', { email: 'customer@example.org', subject: 'Printer on fire', body: 'Help', priority: 'normal', ...fields });
  return Number(res.headers.get('Location')!.split('/').pop());
}

const ticketRow = (w: TestWorkspace, n: number) =>
  env.DB.prepare('SELECT id, status, contact_id, snoozed_until, resolution_due_at FROM tickets WHERE workspace_id = ?1 AND number = ?2')
    .bind(w.workspaceId, n)
    .first<{ id: string; status: string; contact_id: string; snoozed_until: number | null; resolution_due_at: number | null }>();

describe('a refused message is handed back instead of lost', () => {
  it('keeps the agent’s text and note mode when an attachment is too large', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const res = await w.browser.post(`/tickets/${n}/messages`, { kind: 'note', body: 'A long & careful <answer>', files: tooBig() });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('Attachments are limited to 10 MB each.');
    // Escaped, inside the composer's textarea, with "Internal note" still selected.
    expect(html).toMatch(/<textarea[^>]*id="body"[^>]*>A long &amp; careful &lt;answer&gt;<\/textarea>/);
    expect(html).toMatch(/<input[^>]*value="note"[^>]*checked[^>]*id="kind-note"/);
    expect(html).not.toMatch(/<input[^>]*value="reply"[^>]*checked[^>]*id="kind-reply"/);
    // Nothing was stored.
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(count!.n).toBe(1);
  });

  it('keeps the text when "send later" is combined with a file', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const res = await w.browser.post(`/tickets/${n}/messages`, { kind: 'reply', body: 'See you tomorrow', later: '1d', files: new File(['x'], 'a.txt', { type: 'text/plain' }) });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toMatch(/<textarea[^>]*id="body"[^>]*>See you tomorrow<\/textarea>/);
    expect(html).toMatch(/<input[^>]*value="reply"[^>]*checked[^>]*id="kind-reply"/);
  });

  it('an ordinary ticket page still starts with an empty composer on "Public reply"', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const html = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(html).toMatch(/<textarea[^>]*id="body"[^>]*><\/textarea>/);
    expect(html).toMatch(/<input[^>]*value="reply"[^>]*checked[^>]*id="kind-reply"/);
  });

  it('keeps the customer’s portal reply when an attachment is too large', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const t = (await ticketRow(w, n))!;
    const token = await createPortalToken(scoped(env.DB, w.workspaceId), t.contact_id);
    const visitor = new Browser();
    const res = await visitor.post(`/p/${token}/t/${n}/reply`, { body: 'Here is the <log> you asked for', files: tooBig() });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/<textarea name="body"[^>]*>Here is the &lt;log&gt; you asked for<\/textarea>/);
    // And the form is empty again after a reply that went through.
    const ok = await visitor.post(`/p/${token}/t/${n}/reply`, { body: 'Second try' });
    expect(ok.status).toBe(303);
    expect(await (await visitor.get(ok.headers.get('Location')!)).text()).toMatch(/<textarea name="body"[^>]*><\/textarea>/);
  });
});

describe('out-of-office replies do not reopen tickets', () => {
  function mail(o: { from: string; to: string; subject: string; id: string; inReplyTo?: string; headers?: string[]; body?: string }): string {
    return [
      `From: ${o.from}`,
      `To: ${o.to}`,
      `Subject: ${o.subject}`,
      `Message-ID: <${o.id}@mail.example.org>`,
      ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`] : []),
      ...(o.headers ?? []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      o.body ?? 'hello',
      '',
    ].join('\r\n');
  }

  async function solvedTicket() {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const from = `${uniq('away')}@example.org`;
    const first = uniq('first');
    const r = await handleInbound(deps, { from, to, raw: mail({ from, to, subject: 'Invoice missing', id: first }) });
    expect(r.action).toBe('created');
    await w.browser.post(`/tickets/${r.ticket}/update`, { status: 'solved' });
    expect((await ticketRow(w, r.ticket!))!.status).toBe('solved');
    return { w, to, from, n: r.ticket!, thread: `<${first}@mail.example.org>` };
  }

  for (const [name, headers] of [
    ['Auto-Submitted: auto-replied', ['Auto-Submitted: auto-replied']],
    ['X-Autoreply', ['X-Autoreply: yes']],
    ['Precedence: auto_reply', ['Precedence: auto_reply']],
  ] as const) {
    it(`files a vacation responder (${name}) without reopening the solved ticket`, async () => {
      const { w, to, from, n, thread } = await solvedTicket();
      const r = await handleInbound(deps, {
        from,
        to,
        raw: mail({ from, to, subject: 'Automatic reply: Invoice missing', id: uniq('ooo'), inReplyTo: thread, headers: [...headers], body: 'I am out of the office until Monday.' }),
      });
      expect(r).toEqual({ action: 'appended', ticket: n });
      const t = (await ticketRow(w, n))!;
      expect(t.status).toBe('solved');
      const stored = await env.DB.prepare("SELECT body_text FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND body_text LIKE '%out of the office%'").bind(w.workspaceId, t.id).first();
      expect(stored).not.toBeNull();
    });
  }

  it('leaves a snoozed ticket snoozed', async () => {
    const { w, to, from, n, thread } = await solvedTicket();
    await w.browser.post(`/tickets/${n}/update`, { status: 'open' });
    await w.browser.post(`/tickets/${n}/snooze`, { preset: '4h' });
    await handleInbound(deps, { from, to, raw: mail({ from, to, subject: 'Out of office', id: uniq('ooo'), inReplyTo: thread, headers: ['Auto-Submitted: auto-replied'] }) });
    const t = (await ticketRow(w, n))!;
    expect(t.status).toBe('pending');
    expect(t.snoozed_until).toBeGreaterThan(Date.now());
  });

  it('still reopens for a person’s reply, including one relayed by a mailing list or another help desk', async () => {
    for (const headers of [[], ['List-Id: <support.example.org>'], ['Auto-Submitted: auto-generated']]) {
      const { w, to, from, n, thread } = await solvedTicket();
      await handleInbound(deps, { from, to, raw: mail({ from, to, subject: 'Re: Invoice missing', id: uniq('re'), inReplyTo: thread, headers, body: 'Still missing!' }) });
      expect((await ticketRow(w, n))!.status).toBe('open');
    }
  });
});

describe('SLA warning without a first-response target', () => {
  it('warns before the resolution target even though nobody has replied yet', async () => {
    const w = await makeWorkspace();
    await env.DB.prepare("UPDATE sla_policies SET first_response_minutes = 0, resolution_minutes = 240 WHERE workspace_id = ?1 AND priority = 'urgent'").bind(w.workspaceId).run();
    const n = await newTicket(w, { priority: 'urgent', assignee: w.userId });
    const t = (await ticketRow(w, n))!;
    expect(t.resolution_due_at).not.toBeNull();
    const warnings = async () =>
      (await env.DB.prepare("SELECT text FROM notifications WHERE workspace_id = ?1 AND kind = 'sla'").bind(w.workspaceId).all<{ text: string }>()).results.map((r) => r.text);
    await runCron(deps, t.resolution_due_at! - 2 * 3600_000); // too early
    expect(await warnings()).toEqual([]);
    await runCron(deps, t.resolution_due_at! - 20 * 60_000);
    expect(await warnings()).toEqual([`Resolution due in 20 min on #${n}: Printer on fire`]);
    await runCron(deps, t.resolution_due_at! - 10 * 60_000); // same target: no repeat
    expect(await warnings()).toHaveLength(1);
  });
});

describe('"tomorrow" is the team’s morning, not 08:00 UTC', () => {
  const iso = (ms: number | null) => new Date(ms!).toISOString();

  it('wakes at 08:00 in the given time zone', () => {
    const at = Date.UTC(2026, 0, 5, 15, 30); // Mon 07:30 in Los Angeles, 21:00 in Kolkata
    expect(iso(snoozeUntil('1d', at, 'America/Los_Angeles'))).toBe('2026-01-06T16:00:00.000Z');
    expect(iso(snoozeUntil('1w', at, 'America/Los_Angeles'))).toBe('2026-01-12T16:00:00.000Z');
    expect(iso(snoozeUntil('3d', at, 'Asia/Kolkata'))).toBe('2026-01-08T02:30:00.000Z');
    // Late evening in Sydney is already the next calendar day there.
    expect(iso(snoozeUntil('1d', Date.UTC(2026, 5, 1, 13, 0), 'Australia/Sydney'))).toBe('2026-06-01T22:00:00.000Z');
    // Hours-based presets, the UTC default and bad input are unchanged.
    expect(snoozeUntil('4h', at, 'Asia/Kolkata')).toBe(at + 4 * 3600_000);
    expect(iso(snoozeUntil('1d', at))).toBe('2026-01-06T08:00:00.000Z');
    expect(iso(snoozeUntil('1d', at, 'Not/AZone'))).toBe('2026-01-06T08:00:00.000Z');
    expect(snoozeUntil('bogus', at, 'Asia/Kolkata')).toBeNull();
  });

  it('lands on 08:00 local across a daylight-saving change', () => {
    // US clocks go forward on 2026-03-08: Saturday is UTC-5, Sunday morning UTC-4.
    expect(iso(localMorning(Date.UTC(2026, 2, 7, 15, 0), 1, 8, 'America/New_York'))).toBe('2026-03-08T12:00:00.000Z');
    // And back on 2026-11-01.
    expect(iso(localMorning(Date.UTC(2026, 9, 31, 15, 0), 1, 8, 'America/New_York'))).toBe('2026-11-01T13:00:00.000Z');
  });

  it('snoozing uses the time zone of the workspace’s business hours', async () => {
    const w = await makeWorkspace();
    const schedule = JSON.stringify({ tz: 'Asia/Tokyo', days: { 1: [540, 1020], 2: [540, 1020], 3: [540, 1020], 4: [540, 1020], 5: [540, 1020] } });
    await env.DB.prepare('UPDATE workspaces SET business_hours = ?2 WHERE id = ?1').bind(w.workspaceId, schedule).run();
    const n = await newTicket(w);
    const before = Date.now();
    await w.browser.post(`/tickets/${n}/snooze`, { preset: '1d' });
    const until = (await ticketRow(w, n))!.snoozed_until!;
    // 08:00 in Tokyo is 23:00 UTC, on whichever day is "tomorrow" there.
    expect(new Date(until).toISOString().slice(11)).toBe('23:00:00.000Z');
    expect(until).toBe(localMorning(before, 1, 8, 'Asia/Tokyo'));
    expect(until - before).toBeGreaterThan(0);
    expect(until - before).toBeLessThanOrEqual(48 * 3600_000);
  });
});

describe('rule validation only accepts real condition and action names', () => {
  it('refuses names inherited from Object.prototype', () => {
    const ctx = { members: [], groups: [] };
    const action = [{ type: 'add_tag' as const, value: 'vip' }];
    expect(validateRule({ name: 'x', event: 'created', conditions: [{ field: 'constructor' as never, value: 'y' }], actions: action }, ctx)).toBe('Unknown condition.');
    expect(validateRule({ name: 'x', event: 'created', conditions: [], actions: [{ type: 'toString' as never, value: 'y' }] }, ctx)).toBe('Unknown action.');
    expect(typeof validateRule({ name: 'x', event: 'created', conditions: [{ field: 'subject_contains', value: 'y' }], actions: action }, ctx)).toBe('object');
  });
});

describe('web form keeps custom fields when it asks to try again later', () => {
  it('re-renders the public fields with what was typed on the rate-limit page', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/fields', { label: 'Order reference', type: 'text', public: '1' })).status).toBe(303);
    const field = (await env.DB.prepare("SELECT id FROM custom_fields WHERE workspace_id = ?1 AND label = 'Order reference'").bind(w.workspaceId).first<{ id: string }>())!;
    const visitor = new Browser();
    const form = { name: 'Vera', email: 'vera@example.org', subject: 'Where is my parcel', body: 'It has been a week.', [`field_${field.id}`]: 'ORD-<42>' };
    let res = await visitor.post(`/w/${w.slug}/new`, form);
    for (let i = 0; i < 5 && res.status !== 429; i++) res = await visitor.post(`/w/${w.slug}/new`, form);
    expect(res.status).toBe(429);
    const html = await res.text();
    expect(html).toContain('Order reference');
    expect(html).toContain('ORD-&lt;42&gt;');
    expect(html).toContain('It has been a week.');
  });
});

describe('merging a ticket takes the team\u2019s work on it along', () => {
  const count = async (sql: string, ...p: unknown[]) => (await env.DB.prepare(sql).bind(...p).first<{ n: number }>())!.n;

  it('moves followers, logged time, CCs and scheduled messages to the surviving ticket (same requester)', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, { subject: 'Duplicate' });
    const b = await newTicket(w, { subject: 'Original' });
    await w.browser.post(`/tickets/${a}/follow`, { follow: '1' });
    await w.browser.post(`/tickets/${a}/time`, { duration: '45m', note: 'Call' });
    await w.browser.post(`/tickets/${a}/ccs`, { email: 'boss@example.org' });
    await w.browser.post(`/tickets/${a}/messages`, { kind: 'reply', body: 'Scheduled answer', later: '1d' });
    await w.browser.post(`/tickets/${a}/messages`, { kind: 'note', body: 'Scheduled note', later: '1d' });
    const [ta, tb] = [(await ticketRow(w, a))!, (await ticketRow(w, b))!];

    expect((await w.browser.post(`/tickets/${a}/merge`, { into: String(b) })).status).toBe(303);
    expect(await count('SELECT COUNT(*) AS n FROM ticket_followers WHERE workspace_id = ?1 AND ticket_id = ?2 AND user_id = ?3', w.workspaceId, tb.id, w.userId)).toBe(1);
    expect(await count('SELECT COALESCE(SUM(minutes), 0) AS n FROM time_entries WHERE workspace_id = ?1 AND ticket_id = ?2', w.workspaceId, tb.id)).toBe(45);
    expect(await count("SELECT COUNT(*) AS n FROM ticket_ccs WHERE workspace_id = ?1 AND ticket_id = ?2 AND email = 'boss@example.org'", w.workspaceId, tb.id)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM scheduled_messages WHERE workspace_id = ?1 AND ticket_id = ?2', w.workspaceId, tb.id)).toBe(2);
    expect(await count('SELECT COUNT(*) AS n FROM scheduled_messages WHERE workspace_id = ?1 AND ticket_id = ?2', w.workspaceId, ta.id)).toBe(0);

    // And the scheduled reply really goes out, from the surviving ticket.
    await runCron(deps, Date.now() + 2 * 86400_000);
    const sent = await env.DB.prepare("SELECT ticket_id, public FROM messages WHERE workspace_id = ?1 AND body_text LIKE 'Scheduled answer%'").bind(w.workspaceId).first<{ ticket_id: string; public: number }>();
    expect(sent).toEqual({ ticket_id: tb.id, public: 1 });
  });

  it('with another requester: no CCs, the scheduled reply is kept as a note instead of sent or lost', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, { subject: 'Theirs', email: 'someone.else@example.org' });
    const b = await newTicket(w, { subject: 'Ours' });
    await w.browser.post(`/tickets/${a}/ccs`, { email: 'their.boss@example.org' });
    await w.browser.post(`/tickets/${a}/messages`, { kind: 'reply', body: 'Only for someone else', later: '1d' });
    await w.browser.post(`/tickets/${a}/messages`, { kind: 'note', body: 'Team reminder', later: '1d' });
    const tb = (await ticketRow(w, b))!;

    expect((await w.browser.post(`/tickets/${a}/merge`, { into: String(b) })).status).toBe(303);
    expect(await count('SELECT COUNT(*) AS n FROM ticket_ccs WHERE workspace_id = ?1 AND ticket_id = ?2', w.workspaceId, tb.id)).toBe(0);
    // The internal note still waits; the customer reply is no longer queued anywhere.
    const queued = await env.DB.prepare('SELECT ticket_id, body FROM scheduled_messages WHERE workspace_id = ?1').bind(w.workspaceId).all<{ ticket_id: string; body: string }>();
    expect(queued.results).toEqual([{ ticket_id: tb.id, body: 'Team reminder' }]);
    const kept = await env.DB.prepare("SELECT ticket_id, public, author_type FROM messages WHERE workspace_id = ?1 AND instr(body_text, 'cancelled by the merge') > 0 AND instr(body_text, 'Only for someone else') > 0").bind(w.workspaceId).first();
    expect(kept).toEqual({ ticket_id: tb.id, public: 0, author_type: 'system' });
    await runCron(deps, Date.now() + 2 * 86400_000);
    expect(await count("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND body_text LIKE '%Only for someone else%'", w.workspaceId)).toBe(0);
  });
});

describe('a scheduled message on a ticket that was closed meanwhile', () => {
  it('is not sent, but its text stays on the ticket and the author is told', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    await w.browser.post(`/tickets/${n}/messages`, { kind: 'reply', body: 'See you next week', later: '1d' });
    await w.browser.post(`/tickets/${n}/update`, { status: 'closed' });
    await runCron(deps, Date.now() + 2 * 86400_000);
    const t = (await ticketRow(w, n))!;
    expect(t.status).toBe('closed');
    const note = await env.DB.prepare("SELECT public, author_type FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND instr(body_text, 'not sent because the ticket is closed') > 0 AND instr(body_text, 'See you next week') > 0").bind(w.workspaceId, t.id).first();
    expect(note).toEqual({ public: 0, author_type: 'system' });
    const told = await env.DB.prepare("SELECT text FROM notifications WHERE workspace_id = ?1 AND user_id = ?2 AND text LIKE 'Your scheduled reply%'").bind(w.workspaceId, w.userId).first<{ text: string }>();
    expect(told!.text).toBe(`Your scheduled reply on #${n} was not sent: the ticket is closed.`);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND body_text LIKE '%See you next week%'").bind(w.workspaceId).first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM scheduled_messages WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>())!.n).toBe(0);
  });
});

describe('satisfaction survey', () => {
  it('keeps the comment when the form comes back asking for a rating', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w, { email: 'rater@example.org' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Fixed it!', kind: 'reply', status: 'solved' });
    const mail = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'rater@example.org' AND instr(body_text, '/csat/') > 0").bind(w.workspaceId).first<{ body_text: string }>();
    const token = mail!.body_text.split('/csat/')[1]!.split('?')[0]!;
    const res = await new Browser().post(`/csat/${token}`, { comment: 'Quick & friendly' });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/<textarea name="comment"[^>]*>Quick &amp; friendly<\/textarea>/);
  });
});

describe('@mentions picked from the composer list reach the teammate', () => {
  const member = (name: string) => ({ id: name, name, email: 'someone@example.com', role: 'agent' as const });

  it('builds a handle the server recognises, whatever is in the name', () => {
    for (const name of ["Se\u00e1n O'Brien", 'Dana Demo (Billing)', 'Dr. Ada  Lovelace', 'J\u00fcrgen M\u00fcller-Schmidt', 'Li']) {
      const handle = mentionHandle(name);
      expect(handle).toMatch(/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u);
      // What the composer inserts: "@handle " in running text.
      expect(mentionedMembers(`Can you look, @${handle} ? Thanks`, [member(name), member('Somebody Else')]).map((m) => m.name)).toEqual([name]);
    }
    expect(mentionHandle('Dana Demo')).toBe('dana.demo');
  });

  it('puts that handle in the ticket page for the composer', async () => {
    const w = await makeWorkspace();
    await env.DB.prepare("UPDATE users SET name = 'Se\u00e1n O''Brien' WHERE workspace_id = ?1 AND id = ?2").bind(w.workspaceId, w.userId).run();
    const n = await newTicket(w);
    const html = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(html).toContain('&quot;h&quot;:&quot;se\u00e1n.obrien&quot;');
  });
});

describe('long email domains (D1 refuses LIKE patterns over 50 bytes)', () => {
  const longDomain = 'customer-success.a-rather-long-company-name-international.example';

  it('creates an organization for a long domain and links its existing contacts', async () => {
    expect(longDomain.length).toBeGreaterThan(50);
    const w = await makeWorkspace();
    await newTicket(w, { email: `amy@${longDomain}` });
    await newTicket(w, { email: `amy@not-${longDomain}` });
    const res = await w.browser.post('/contacts/orgs', { name: 'Long Name International', domain: longDomain });
    expect(res.status).toBeLessThan(400);
    const linked = await env.DB.prepare('SELECT c.email FROM contacts c JOIN organizations o ON o.workspace_id = c.workspace_id AND o.id = c.organization_id WHERE c.workspace_id = ?1').bind(w.workspaceId).all<{ email: string }>();
    expect(linked.results.map((r) => r.email)).toEqual([`amy@${longDomain}`]);
    // Short domains behave as before.
    const ws = scoped(env.DB, w.workspaceId);
    await newTicket(w, { email: 'bob@short.example' });
    expect(typeof (await createOrg(ws, 'Short', 'short.example', null))).toBe('object');
    expect((await env.DB.prepare("SELECT organization_id AS o FROM contacts WHERE workspace_id = ?1 AND email = 'bob@short.example'").bind(w.workspaceId).first<{ o: string | null }>())!.o).not.toBeNull();
  });

  it('lets an admin delete spam and block its long sender domain', async () => {
    const w = await makeWorkspace();
    const spamDomain = 'mail.cheap-pills-and-watches-best-prices-online-today.example';
    const n = await newTicket(w, { email: `promo@${spamDomain}` });
    const res = await w.browser.post(`/tickets/${n}/spam`, { block: 'domain' });
    expect(res.status).toBe(303);
    const ws = scoped(env.DB, w.workspaceId);
    expect(await isBlocked(ws, `other@${spamDomain}`)).toBe(true);
  });

  it('still refuses to block a domain or address a teammate is on', async () => {
    const w = await makeWorkspace();
    const ws = scoped(env.DB, w.workspaceId);
    await env.DB.prepare('UPDATE users SET email = ?3 WHERE workspace_id = ?1 AND id = ?2').bind(w.workspaceId, w.userId, `owner@${longDomain}`).run();
    expect(await blockRefusal(ws, `@${longDomain}`)).toBe('That would block a member of your team.');
    expect(await blockRefusal(ws, `owner@${longDomain}`)).toBe('That would block a member of your team.');
    expect(await blockRefusal(ws, `@sub.${longDomain}`)).toBeNull();
    expect(await blockRefusal(ws, `@x${longDomain}`)).toBeNull();
    expect(await blockRefusal(ws, `someone.else@${longDomain}`)).toBeNull();
    expect(await blockRefusal(ws, '@gmail.com')).toContain('shared mail provider');
  });
});

describe('import does not turn names into email addresses', () => {
  it('skips contacts without a real address and imports their tickets without a requester', async () => {
    const w = await makeWorkspace();
    const doc = {
      format: 'flaredesk-export',
      version: 1,
      contacts: [{ email: 'John Smith', name: 'John Smith' }, { email: ' Real.Person@Example.org ', name: 'Real Person' }],
      tickets: [
        { subject: 'From a name', requester_email: 'John Smith', messages: [{ author_type: 'contact', body: 'hi' }] },
        { subject: 'From an address', requester_email: 'real.person@example.org', messages: [{ author_type: 'contact', body: 'hello' }] },
      ],
    };
    const fd = new FormData();
    fd.set('_csrf', w.browser.csrf);
    fd.set('file', new File([JSON.stringify(doc)], 'export.json', { type: 'application/json' }));
    const res = await w.browser.fetch('/settings/data/import', { method: 'POST', body: fd });
    expect(res.status).toBeLessThan(400);
    // The summary says so, instead of leaving a wrong column unnoticed.
    const summary = await res.text();
    expect(summary).toContain('Imported 2 tickets');
    expect(summary).toContain('1 ticket has no requester');
    const contacts = await env.DB.prepare('SELECT email, name FROM contacts WHERE workspace_id = ?1').bind(w.workspaceId).all();
    expect(contacts.results).toEqual([{ email: 'real.person@example.org', name: 'Real Person' }]);
    const tickets = await env.DB.prepare('SELECT t.subject, c.email FROM tickets t LEFT JOIN contacts c ON c.workspace_id = t.workspace_id AND c.id = t.contact_id WHERE t.workspace_id = ?1 ORDER BY t.subject')
      .bind(w.workspaceId)
      .all();
    expect(tickets.results).toEqual([
      { subject: 'From a name', email: null },
      { subject: 'From an address', email: 'real.person@example.org' },
    ]);
    // A ticket without a requester still opens, and so does the list.
    const n = (await env.DB.prepare("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'From a name'").bind(w.workspaceId).first<{ number: number }>())!.number;
    expect((await w.browser.get(`/tickets/${n}`)).status).toBe(200);
    expect((await w.browser.get('/tickets?status=all')).status).toBe(200);
  });
});

describe('import summary', () => {
  it('says nothing about requesters when every address is fine, and counts a CSV column of names', async () => {
    const w = await makeWorkspace();
    const send = async (name: string, type: string, content: string) => {
      const fd = new FormData();
      fd.set('_csrf', w.browser.csrf);
      fd.set('file', new File([content], name, { type }));
      return (await w.browser.fetch('/settings/data/import', { method: 'POST', body: fd })).text();
    };
    const good = await send('ok.csv', 'text/csv', 'subject,email,body\nHello,ann@example.org,Hi there\nNo address,,Left blank\n');
    expect(good).toContain('Imported 2 tickets');
    expect(good).not.toContain('no requester');
    const names = await send('names.csv', 'text/csv', 'subject,requester,body\nOne,Ann Example,a\nTwo,Bob Example,b\n');
    expect(names).toContain('Imported 2 tickets');
    expect(names).toContain('2 tickets have no requester');
  });
});

describe('workspace import: contacts', () => {
  /** D1 wrapper that counts round trips (each query or batch is one). */
  function counting(db: D1Database) {
    const raw = new WeakMap<object, D1PreparedStatement>();
    const out = { trips: 0, db: null as unknown as D1Database };
    const wrap = (st: D1PreparedStatement): D1PreparedStatement => {
      const p = new Proxy(st, {
        get(t, k) {
          if (k === 'bind') return (...a: unknown[]) => wrap(t.bind(...a));
          const v = (t as unknown as Record<string | symbol, unknown>)[k];
          if (typeof v !== 'function') return v;
          return (...a: unknown[]) => {
            if (k === 'first' || k === 'all' || k === 'run') out.trips++;
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      });
      raw.set(p, st);
      return p;
    };
    out.db = {
      prepare: (sql: string) => wrap(db.prepare(sql)),
      batch: (stmts: D1PreparedStatement[]) => {
        out.trips++;
        return db.batch(stmts.map((x) => raw.get(x) ?? x));
      },
    } as unknown as D1Database;
    return out;
  }

  it('imports a 400-person address book in a handful of queries, filling blanks only', async () => {
    const { importWorkspace } = await import('../src/lib/transfer');
    const { Scoped } = await import('../src/lib/db');
    const w = await makeWorkspace();
    // Someone the desk already knows, with a name an agent corrected and no phone.
    await w.browser.post('/tickets/new', { email: 'p7@acme.example', name: 'Corrected Name', subject: 'Hi', body: 'x', priority: 'normal' });
    const contacts = Array.from({ length: 400 }, (_, i) => ({
      email: i % 2 ? `P${i}@Acme.example` : `p${i}@gmail.com`,
      name: `Person ${i}`,
      phone: `555-${i}`,
      organization: i === 0 ? 'Friends' : null,
    }));
    contacts.push({ email: 'p3@acme.example', name: 'Duplicate row', phone: '', organization: null }, { email: 'Not An Address', name: 'x', phone: '', organization: null });
    const doc = {
      format: 'flaredesk-export',
      version: 1,
      organizations: [{ name: 'Acme', domain: 'acme.example' }, { name: 'Friends' }],
      contacts,
      tickets: [],
    };
    const c = counting(env.DB);
    const r = await importWorkspace(new Scoped(c.db, w.workspaceId), doc, { type: 'agent', id: w.userId, name: 'Owner' });
    expect(r).toMatchObject({ contacts: 399 });
    // Was ~3 queries per contact, which a real address book takes past D1's per-request limit.
    expect(c.trips).toBeLessThan(40);

    const row = (email: string) =>
      env.DB.prepare(
        'SELECT c.name, c.phone, o.name AS org FROM contacts c LEFT JOIN organizations o ON o.id = c.organization_id WHERE c.workspace_id = ?1 AND c.email = ?2',
      )
        .bind(w.workspaceId, email)
        .first();
    expect(await row('p7@acme.example')).toEqual({ name: 'Corrected Name', phone: '555-7', org: 'Acme' });
    expect(await row('p3@acme.example')).toEqual({ name: 'Person 3', phone: '555-3', org: 'Acme' });
    expect(await row('p0@gmail.com')).toEqual({ name: 'Person 0', phone: '555-0', org: 'Friends' });
    expect(await row('p2@gmail.com')).toEqual({ name: 'Person 2', phone: '555-2', org: null });

    const tooMany = await importWorkspace(new Scoped(env.DB, w.workspaceId), { ...doc, contacts: Array.from({ length: 5001 }, () => ({})) }, { type: 'agent', id: w.userId, name: 'Owner' });
    expect(tooMany).toContain('At most 5000 contacts');
  });
});
