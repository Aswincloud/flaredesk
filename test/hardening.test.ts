import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleInbound } from '../src/channels/email';
import { postChat } from '../src/lib/chat';
import { scoped } from '../src/lib/db';
import { attemptDelivery, internalHost, validWebhookUrl } from '../src/lib/webhooks';
import { redactLinks } from '../src/lib/mailer';
import { BASE, Browser, inviteAgent, makeWorkspace } from './helpers';

afterEach(() => vi.restoreAllMocks());

describe('outgoing request egress (SSRF)', () => {
  it('rejects loopback, private, link-local and metadata targets', () => {
    for (const url of [
      'https://localhost/x',
      'https://127.0.0.1/x',
      'https://2130706433/x', // decimal form of 127.0.0.1
      'https://0x7f.1/x',
      'https://10.1.2.3/',
      'https://172.20.0.1/',
      'https://192.168.1.1/',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/',
      'https://0.0.0.0/',
      'https://[::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://[fd00::1]/',
      'https://[fe80::1]/',
      'https://metadata.google.internal/',
      'https://printer.local/',
      'https://intranet/',
    ]) {
      expect(validWebhookUrl(url), url).toBe(false);
    }
  });

  it('accepts ordinary public https endpoints', () => {
    expect(validWebhookUrl('https://hooks.example.com/x')).toBe(true);
    expect(validWebhookUrl('https://8.8.8.8/hook')).toBe(true);
    expect(internalHost('hooks.slack.com')).toBe(false);
  });

  it('refuses to save an internal webhook URL in settings', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/settings/webhooks', { url: 'https://169.254.169.254/latest', events: 'ticket.created' });
    expect(res.status).toBe(400);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM webhooks WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it('never fetches an internal URL that is already stored', async () => {
    const w = await makeWorkspace();
    const ws = scoped(env.DB, w.workspaceId);
    await ws.run(
      `INSERT INTO webhooks (workspace_id, id, url, secret, events, active, created_at) VALUES (?1, 'h1', 'https://127.0.0.1/x', 's', 'ticket.created', 1, 0)`,
    );
    await ws.run(
      `INSERT INTO webhook_deliveries (workspace_id, id, webhook_id, event, payload, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?1, 'd1', 'h1', 'ticket.created', '{}', 'pending', 0, 0, 0, 0)`,
    );
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(await attemptDelivery(ws, 'd1')).toBe('pending');
    expect(spy).not.toHaveBeenCalled();
    const row = await ws.first<{ error: string }>("SELECT error FROM webhook_deliveries WHERE workspace_id = ?1 AND id = 'd1'");
    expect(row!.error).toMatch(/not allowed/);
  });

  it('chat posts skip internal URLs and do not follow redirects', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/' } }));
    expect(await postChat('https://10.0.0.1/hook', 'hi')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(await postChat('https://hooks.example.com/x', 'hi')).toBe(false);
    expect(spy.mock.calls[0]![1]!.redirect).toBe('manual');
  });
});

describe('knowledge-base markdown links', () => {
  it('does not turn /\\host into a same-site link (browsers read it as //host)', async () => {
    const { renderMarkdown } = await import('../src/lib/markdown');
    expect(renderMarkdown('[x](/\\evil.example)')).not.toContain('href');
    expect(renderMarkdown('[x](//evil.example)')).not.toContain('href');
    expect(renderMarkdown('[ok](/w/acme/kb/start)')).toContain('href="/w/acme/kb/start"');
  });
});

describe('public help center abuse', () => {
  it('counts an article view once per visitor per day', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/kb/new', { title: 'Counted once', body: 'x', published: '1' });
    const visitor = new Browser();
    for (let i = 0; i < 3; i++) expect((await visitor.get(`/w/${w.slug}/kb/counted-once`)).status).toBe(200);
    await new Browser().get(`/w/${w.slug}/kb/counted-once`);
    const row = await env.DB.prepare("SELECT views FROM articles WHERE workspace_id = ?1 AND slug = 'counted-once'").bind(w.workspaceId).first<{ views: number }>();
    expect(row!.views).toBe(2);
  });
});

describe('accessibility markup', () => {
  it('puts aria-sort on header cells, keeps sidebar ids stable and names every column', async () => {
    const w = await makeWorkspace();
    const created = await w.browser.post('/tickets/new', { email: 'a11y@example.com', subject: 'A11y', body: 'x', priority: 'normal' });
    const n = created.headers.get('Location')!.split('/').pop();
    const list = await (await w.browser.get('/tickets')).text();
    expect(list).toMatch(/<th[^>]*aria-sort="descending"/);
    expect(list).not.toMatch(/<a[^>]*aria-sort=/);
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    for (const id of ['prop-status', 'prop-priority', 'prop-assignee', 'prop-tags']) expect(page).toContain(`id="${id}"`);
    for (const path of ['/settings/team', '/settings/api-keys', '/settings/webhooks', '/settings/blocked', '/settings/tags']) {
      const html = await (await w.browser.get(path)).text();
      expect(html, path).not.toContain('<th></th>');
    }
  });

  it('keeps what was typed when a webhook is rejected', async () => {
    const w = await makeWorkspace();
    const fd = new FormData();
    fd.set('_csrf', w.browser.csrf);
    fd.set('url', 'https://192.168.0.10/hook');
    fd.append('events', 'ticket.created');
    const res = await w.browser.fetch('/settings/webhooks', { method: 'POST', body: fd });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('value="https://192.168.0.10/hook"');
    expect(html).toMatch(/value="ticket.created" checked/);
    expect(html).not.toMatch(/value="message.created" checked/);
  });

  it('starts the command palette collapsed for screen readers', async () => {
    const w = await makeWorkspace();
    const html = await (await w.browser.get('/tickets')).text();
    expect(html).toMatch(/id="palette-input"[^>]*aria-expanded="false"/);
    expect(html).toMatch(/id="palette-input"[^>]*aria-autocomplete="list"/);
  });

  it('keeps what was typed when a custom field is rejected', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/settings/fields', { label: 'Plan', type: 'select', options: 'Only one', public: '1' });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('value="Plan"');
    expect(html).toContain('value="Only one"');
    expect(html).toMatch(/value="select" selected/);
    expect(html).toMatch(/name="public" value="1" checked/);
  });

  it('explains a bad organization domain', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/contacts/orgs', { name: 'Acme', domain: 'not a domain' });
    const html = await (await w.browser.get(res.headers.get('Location')!)).text();
    expect(html).toContain('Enter a domain like acme.com.');
  });
});

describe('web-form impersonation', () => {
  it('flags web-form tickets as unverified until the requester writes from their mailbox', async () => {
    const w = await makeWorkspace();
    await new Browser().post(`/w/${w.slug}/new`, { email: 'claimed@customer.test', subject: 'Send my invoice', body: 'to this address please' });
    const row = await env.DB.prepare('SELECT number FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ number: number }>();
    expect(await (await w.browser.get(`/tickets/${row!.number}`)).text()).toContain('Unverified sender');
    const to = `${w.slug}+${row!.number}@example.com`;
    const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };
    const reply = (id: string, auth: boolean) =>
      (auth ? 'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=customer.test\r\n' : '') +
      `From: claimed@customer.test\r\nTo: ${to}\r\nSubject: Re [#${row!.number}]\r\nMessage-ID: <${id}>\r\n\r\nyes it's me\r\n`;
    // A forged From: (no DMARC/DKIM pass) must not clear the warning.
    await handleInbound(deps, { from: 'claimed@customer.test', to, raw: reply('forged@customer.test', false) });
    expect(await (await w.browser.get(`/tickets/${row!.number}`)).text()).toContain('Unverified sender');
    await handleInbound(deps, { from: 'claimed@customer.test', to, raw: reply('real@customer.test', true) });
    expect(await (await w.browser.get(`/tickets/${row!.number}`)).text()).not.toContain('Unverified sender');
  });

  it('merging a real ticket into an unverified web-form ticket keeps its history internal', async () => {
    const w = await makeWorkspace();
    const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };
    const to = `${w.slug}@example.com`;
    const real = await handleInbound(deps, { from: 'vip@customer.test', to, raw: `From: vip@customer.test\r\nTo: ${to}\r\nSubject: Account\r\nMessage-ID: <acct@customer.test>\r\n\r\nmy account number is 1234\r\n` });
    await new Browser().post(`/w/${w.slug}/new`, { email: 'vip@customer.test', subject: 'Follow-up', body: 'please merge my earlier ticket' });
    const web = await env.DB.prepare("SELECT number FROM tickets WHERE workspace_id = ?1 AND channel = 'web'").bind(w.workspaceId).first<{ number: number }>();
    await w.browser.post(`/tickets/${real.ticket}/merge`, { into: String(web!.number) });
    const moved = await env.DB.prepare("SELECT public FROM messages WHERE workspace_id = ?1 AND body_text LIKE '%account number%'").bind(w.workspaceId).first<{ public: number }>();
    expect(moved!.public).toBe(0);
  });
});

describe('portal requests', () => {
  it('requests from the emailed portal link are not flagged as unverified', async () => {
    const w = await makeWorkspace();
    const v = new Browser();
    await v.post(`/w/${w.slug}/new`, { email: 'pat@customer.test', subject: 'First', body: 'x' });
    await v.post(`/w/${w.slug}/portal`, { email: 'pat@customer.test' });
    const mail = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'pat@customer.test' AND body_text LIKE '%/p/%' ORDER BY created_at DESC")
      .bind(w.workspaceId)
      .first<{ body_text: string }>();
    const link = /\/p\/[A-Za-z0-9_-]+/.exec(mail!.body_text)![0];
    expect((await v.post(`${link}/new`, { subject: 'Second', body: 'y' })).status).toBe(303);
    const t = await env.DB.prepare("SELECT number, requester_verified FROM tickets WHERE workspace_id = ?1 AND subject = 'Second'").bind(w.workspaceId).first<{ number: number; requester_verified: number }>();
    expect(t!.requester_verified).toBe(1);
    expect(await (await w.browser.get(`/tickets/${t!.number}`)).text()).not.toContain('Unverified sender');
  });
});

describe('caching of private pages', () => {
  it('marks signed-in and portal pages no-store, leaves public pages alone', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.get('/tickets')).headers.get('Cache-Control')).toBe('private, no-store');
    expect((await w.browser.get('/settings')).headers.get('Cache-Control')).toBe('private, no-store');
    const v = new Browser();
    const done = await (await v.post(`/w/${w.slug}/new`, { email: 'cache@customer.test', subject: 'C', body: 'x' })).text();
    const link = /\/p\/[A-Za-z0-9_-]+/.exec(done)![0];
    expect((await v.get(link)).headers.get('Cache-Control')).toBe('private, no-store');
    // Public, signed-out pages are untouched.
    expect((await new Browser().get('/login')).headers.get('Cache-Control')).toBeNull();
  });
});

describe('idle rules', () => {
  it('two idle rules do not re-arm each other forever', async () => {
    const { runCron } = await import('../src/lib/cron');
    const deps = { env, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), origin: 'https://desk.test' };
    const w = await makeWorkspace();
    await w.browser.post('/settings/rules', { name: 'A', event: 'idle', idle_hours: '1', cond_0: 'status:pending', action_0: 'add_note', action_0_text: 'Nudge A' });
    await w.browser.post('/settings/rules', { name: 'B', event: 'idle', idle_hours: '2', cond_0: 'status:pending', action_0: 'add_note', action_0_text: 'Nudge B' });
    await w.browser.post('/tickets/new', { email: 'loop@example.com', subject: 'Loop', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/1/update', { status: 'pending' });
    const start = Date.now();
    await env.DB.prepare('UPDATE tickets SET updated_at = ?2 WHERE workspace_id = ?1').bind(w.workspaceId, start - 3 * 3_600_000).run();
    const count = async (text: string) =>
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text = ?2').bind(w.workspaceId, text).first<{ n: number }>())!.n;
    for (const h of [0, 3, 5, 8, 12, 20, 40]) await runCron(deps, start + h * 3_600_000);
    // Each fires once for this quiet spell (B escalates after A), then both stay quiet.
    expect(await count('Nudge A')).toBe(1);
    expect(await count('Nudge B')).toBe(1);
  });
});

describe('cron fairness', () => {
  it('rotates which workspace goes first and eventually reaches every one', async () => {
    const { cronOrder } = await import('../src/lib/cron');
    const list = Array.from({ length: 7 }, (_, i) => i);
    const firsts = new Set<number>();
    for (let tick = 0; tick < 7; tick++) {
      const order = cronOrder(list, tick * 300_000);
      expect([...order].sort()).toEqual(list);
      firsts.add(order[0]!);
    }
    expect(firsts.size).toBe(7);
    const big = Array.from({ length: 600 }, (_, i) => i);
    const seen = new Set<number>();
    for (let tick = 0; tick < 600; tick += 100) cronOrder(big, tick * 300_000).forEach((x) => seen.add(x));
    expect(seen.size).toBe(600);
    expect(cronOrder([], 0)).toEqual([]);
  });
});

describe('collaborator guard', () => {
  it('cannot be bypassed with a percent-encoded path', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'cust@example.com', subject: 'Enc', body: 'x', priority: 'normal' });
    const collab = await inviteAgent(w, `eng-${w.slug}@example.com`, 'collaborator');
    for (const path of ['/%74ickets/1/update', '/tickets/1/%75pdate', '/%73ettings/team']) {
      const res = path.includes('settings') ? await collab.get(path) : await collab.post(path, { status: 'solved' });
      expect(res.status, path).not.toBe(303);
      expect(res.status, path).not.toBe(200);
    }
    const t = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ status: string }>();
    expect(t!.status).toBe('new');
  });
});

describe('live WebSocket', () => {
  it('refuses handshakes from another origin', async () => {
    const w = await makeWorkspace();
    const res = await exports.default.fetch(
      new Request(BASE + '/live', { headers: { Upgrade: 'websocket', Cookie: w.browser.cookieHeader(), Origin: 'https://evil.example' } }),
    );
    expect(res.status).toBe(403);
    expect(res.webSocket).toBeNull();
  });
});

describe('inbound email sender spoofing', () => {
  const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };
  const AUTH = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=customer.test; dmarc=pass header.from=customer.test\r\n';
  const mail = (o: { from: string; to: string; cc?: string; subject: string; id: string; auth?: boolean; replyTo?: string }) =>
    (o.auth ? AUTH : '') +
    (o.replyTo ? `In-Reply-To: <${o.replyTo}>\r\n` : '') +
    `From: ${o.from}\r\nTo: ${o.to}\r\n` +
    (o.cc ? `Cc: ${o.cc}\r\n` : '') +
    `Subject: ${o.subject}\r\nMessage-ID: <${o.id}>\r\n\r\nbody\r\n`;

  it('a forged requester reply by ticket number cannot add CCs', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const first = await handleInbound(deps, { from: 'vic@customer.test', to, raw: mail({ from: 'vic@customer.test', to, subject: 'Help', id: 'v1@customer.test' }) });
    const plus = `${w.slug}+${first.ticket}@example.com`;
    const forged = mail({ from: 'vic@customer.test', to: plus, cc: 'attacker@evil.test', subject: 'more', id: 'f1@evil.test' });
    expect((await handleInbound(deps, { from: 'attacker@evil.test', to: plus, raw: forged })).action).toBe('appended');
    const ccs = await env.DB.prepare('SELECT email FROM ticket_ccs WHERE workspace_id = ?1').bind(w.workspaceId).all();
    expect(ccs.results).toEqual([]);

    // The genuine, authenticated requester still can.
    const real = mail({ from: 'vic@customer.test', to: plus, cc: 'boss@customer.test', subject: 'more', id: 'v2@customer.test', auth: true });
    await handleInbound(deps, { from: 'vic@customer.test', to: plus, raw: real });
    const after = await env.DB.prepare('SELECT email FROM ticket_ccs WHERE workspace_id = ?1').bind(w.workspaceId).all<{ email: string }>();
    expect(after.results.map((r) => r.email)).toEqual(['boss@customer.test']);
  });

  it('a forged new email cannot copy in outsiders', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    await handleInbound(deps, { from: 'vic@customer.test', to, raw: mail({ from: 'vic@customer.test', to, cc: 'attacker@evil.test', subject: 'Hi', id: 'n1@evil.test' }) });
    const ccs = await env.DB.prepare('SELECT email FROM ticket_ccs WHERE workspace_id = ?1').bind(w.workspaceId).all();
    expect(ccs.results).toEqual([]);
  });

  it("mail from a merged-in ticket's other requester stays internal", async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const a = await handleInbound(deps, { from: 'a@customer.test', to, raw: mail({ from: 'a@customer.test', to, subject: 'A', id: 'a1@customer.test' }) });
    const b = await handleInbound(deps, { from: 'b@other.test', to, raw: mail({ from: 'b@other.test', to, subject: 'B', id: 'b1@other.test' }) });
    await w.browser.post(`/tickets/${b.ticket}/merge`, { into: String(a.ticket) });
    const r = await handleInbound(deps, { from: 'b@other.test', to, raw: mail({ from: 'b@other.test', to, subject: `Re [#${b.ticket}]`, id: 'b2@other.test', replyTo: 'b1@other.test' }) });
    expect(r).toEqual({ action: 'appended', ticket: a.ticket });
    const m = await env.DB.prepare("SELECT public FROM messages WHERE workspace_id = ?1 AND email_message_id = '<b2@other.test>'").bind(w.workspaceId).first<{ public: number }>();
    expect(m!.public).toBe(0);
  });

  it('unauthenticated mail claiming to be a teammate is not filed under their name', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const first = await handleInbound(deps, { from: 'vic@customer.test', to, raw: mail({ from: 'vic@customer.test', to, subject: 'Help', id: 'v3@customer.test' }) });
    const plus = `${w.slug}+${first.ticket}@example.com`;
    await handleInbound(deps, { from: w.email, to: plus, raw: mail({ from: w.email, to: plus, subject: 'x', id: 'f2@evil.test', replyTo: 'v3@customer.test' }) });
    const m = await env.DB.prepare("SELECT author_type, author_id, public, body_text FROM messages WHERE workspace_id = ?1 AND email_message_id = '<f2@evil.test>'")
      .bind(w.workspaceId)
      .first<{ author_type: string; author_id: string | null; public: number; body_text: string }>();
    expect(m!.author_type).toBe('system');
    expect(m!.author_id).toBeNull();
    expect(m!.public).toBe(0);
    expect(m!.body_text).toMatch(/^Unverified email/);
  });
});

describe('outbox credential links', () => {
  it("an admin can't read another teammate's password-reset link in the outbox", async () => {
    const w = await makeWorkspace();
    const adminEmail = `adm-${w.slug}@example.com`;
    const admin = await inviteAgent(w, adminEmail);
    await env.DB.prepare("UPDATE memberships SET role = 'admin' WHERE workspace_id = ?1 AND user_id = (SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2)")
      .bind(w.workspaceId, adminEmail)
      .run();
    await new Browser().post('/forgot', { email: w.email });
    const row = await env.DB.prepare("SELECT id FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'Reset your%'").bind(w.workspaceId).first<{ id: string }>();
    const page = await (await admin.get(`/settings/outbox/${row!.id}`)).text();
    expect(page).not.toContain('/reset/');
    expect(page).toContain('link removed');
    // The recipient (e.g. checking the log driver) still sees it.
    expect(await (await w.browser.get(`/settings/outbox/${row!.id}`)).text()).toContain('/reset/');
  });

  it('agents can bin untouched spam but not tickets the team already answered', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, `ag-${w.slug}@example.com`);
    const to = `${w.slug}@example.com`;
    const mk = async (id: string) =>
      (await handleInbound({ env, waitUntil: () => {}, origin: 'https://desk.test' }, { from: 'c@customer.test', to, raw: `From: c@customer.test\r\nTo: ${to}\r\nSubject: s\r\nMessage-ID: <${id}>\r\n\r\nb\r\n` })).ticket!;
    const answered = await mk('ans@customer.test');
    await w.browser.post(`/tickets/${answered}/messages`, { body: 'Hello', kind: 'reply' });
    expect((await agent.post(`/tickets/${answered}/spam`, {})).status).toBe(403);
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, answered).first<{ n: number }>();
    expect(left!.n).toBe(1);
    const junk = await mk('junk@customer.test');
    expect((await agent.post(`/tickets/${junk}/spam`, {})).status).toBe(303);
    // Admins still can.
    expect((await w.browser.post(`/tickets/${answered}/spam`, {})).status).toBe(303);
  });

  it('redacts the stored copy once a real driver delivered it', () => {
    expect(redactLinks('Go to https://desk.test/reset/abc123 now')).toBe('Go to [link removed from the stored copy] now');
  });
});
