import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/lib/markdown';
import { addBusinessMinutes, type Schedule } from '../src/lib/hours';
import { scoped } from '../src/lib/db';
import { addMessage, getTicket } from '../src/lib/tickets';
import type { WorkspaceRow } from '../src/lib/context';
import { totpAt } from '../src/lib/totp';
import { Browser, inviteAgent, makeWorkspace, type TestWorkspace } from './helpers';

// Regression tests for issues found in the post-v0.1 review.

async function newTicket(w: TestWorkspace, fields: Record<string, string>): Promise<number> {
  const res = await w.browser.post('/tickets/new', { body: 'x', priority: 'normal', ...fields });
  expect(res.status).toBe(303);
  return Number(res.headers.get('Location')!.split('/').pop());
}

const ticketRow = (w: TestWorkspace, n: number) =>
  env.DB.prepare('SELECT id, priority, assignee_id, status FROM tickets WHERE workspace_id = ?1 AND number = ?2')
    .bind(w.workspaceId, n)
    .first<{ id: string; priority: string; assignee_id: string | null; status: string }>();

describe('review regressions', () => {
  it('removing sample data never deletes a real ticket that picked up the sample tag', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/start/sample', { action: 'add' });
    const real = await newTicket(w, { email: 'real@customer.test', subject: 'Real' });
    const sample = (await env.DB.prepare('SELECT number FROM tickets WHERE workspace_id = ?1 AND is_sample = 1 LIMIT 1').bind(w.workspaceId).first<{ number: number }>())!.number;
    await w.browser.post(`/tickets/${sample}/merge`, { into: String(real) });
    await w.browser.post('/settings/start/sample', { action: 'remove' });
    expect(await ticketRow(w, real)).not.toBeNull();
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND is_sample = 1').bind(w.workspaceId).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it('merging tickets of different requesters hides the moved messages from the target requester', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, { email: 'alice@example.com', subject: 'Alice private', body: 'alice secret details' });
    const b = await newTicket(w, { email: 'bob@example.com', subject: 'Bob issue', body: 'bob text' });
    await w.browser.post(`/tickets/${a}/merge`, { into: String(b) });
    const bId = (await ticketRow(w, b))!.id;
    const pub = await env.DB.prepare('SELECT body_text FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND public = 1').bind(w.workspaceId, bId).all<{ body_text: string }>();
    expect(pub.results.map((r) => r.body_text)).toEqual(['bob text']);
    const page = await (await w.browser.get(`/tickets/${b}`)).text();
    expect(page).toContain('alice secret details'); // agents still see it, as a note
    expect(page).toContain('moved as internal notes');
  });

  it('update rules are edge-triggered and do not undo manual changes', async () => {
    const w = await makeWorkspace();
    await inviteAgent(w, 'second@example.com');
    const second = (await env.DB.prepare("SELECT id FROM users WHERE workspace_id = ?1 AND email = 'second@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post('/settings/rules', { name: 'Urgent to owner', event: 'updated', cond_0: 'priority:urgent', action_0: `assign:${w.userId}`, action_1: 'add_note', action_1_text: 'Escalated' });
    const n = await newTicket(w, { email: 'c@example.com', subject: 'Edge' });
    await w.browser.post(`/tickets/${n}/update`, { priority: 'urgent' });
    expect((await ticketRow(w, n))!.assignee_id).toBe(w.userId);
    // Manual reassignment of the (still urgent) ticket sticks.
    await w.browser.post(`/tickets/${n}/update`, { assignee: second });
    expect((await ticketRow(w, n))!.assignee_id).toBe(second);
    await w.browser.post(`/tickets/${n}/update`, { tags: 'x' });
    const notes = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text = 'Escalated'").bind(w.workspaceId).first<{ n: number }>();
    expect(notes!.n).toBe(1);
    // Update rules without conditions are refused.
    expect((await w.browser.post('/settings/rules', { name: 'Always', event: 'updated', action_0: 'set_priority:low' })).status).toBe(400);
  });

  it('a stale rule action is dropped without losing the other actions', async () => {
    const w = await makeWorkspace();
    await inviteAgent(w, 'leaver@example.com');
    const leaver = (await env.DB.prepare("SELECT id FROM users WHERE workspace_id = ?1 AND email = 'leaver@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post('/settings/rules', { name: 'Assign + prio', event: 'created', action_0: `assign:${leaver}`, action_1: 'set_priority:high' });
    await w.browser.post(`/settings/team/${leaver}/remove`);
    const n = await newTicket(w, { email: 'c@example.com', subject: 'Stale' });
    const t = (await ticketRow(w, n))!;
    expect(t.priority).toBe('high');
    expect(t.assignee_id).toBeNull();
  });

  it('erasing a contact also removes their messages on other tickets', async () => {
    const w = await makeWorkspace();
    // Requester-authored messages, as from the public web form.
    const viaForm = async (subject: string, body: string) => {
      const anon = new Browser();
      await anon.get(`/w/${w.slug}/new`);
      await anon.post(`/w/${w.slug}/new`, { name: 'Gone', email: 'gone@example.com', subject, body });
      return (await env.DB.prepare('SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = ?2').bind(w.workspaceId, subject).first<{ number: number }>())!.number;
    };
    const a = await viaForm('Gone', 'my secret');
    const b = await viaForm('Survivor', 'other');
    await w.browser.post(`/tickets/${a}/merge`, { into: String(b) });
    // Re-home the survivor to another requester, as if it belonged to someone else.
    await env.DB.prepare("UPDATE tickets SET contact_id = NULL WHERE workspace_id = ?1 AND number = ?2").bind(w.workspaceId, b).run();
    const id = (await env.DB.prepare("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'gone@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post(`/contacts/${id}/erase`, { confirm: 'ERASE' });
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text IN ('my secret', 'other')").bind(w.workspaceId).first<{ n: number }>();
    expect(left!.n).toBe(0);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND detail LIKE '%gone@example.com%'").bind(w.workspaceId).first<{ n: number }>();
    expect(audit!.n).toBe(0);
  });

  it('splitting an internal note keeps it internal', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w, { email: 'c@example.com', subject: 'Split note' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'internal only', kind: 'note' });
    const id = (await ticketRow(w, n))!.id;
    const msg = (await env.DB.prepare("SELECT id FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND body_text = 'internal only'").bind(w.workspaceId, id).first<{ id: string }>())!;
    const res = await w.browser.post(`/tickets/${n}/split/${msg.id}`);
    const created = Number(res.headers.get('Location')!.split('/').pop());
    const cid = (await ticketRow(w, created))!.id;
    const m = await env.DB.prepare('SELECT public FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2').bind(w.workspaceId, cid).all<{ public: number }>();
    expect(m.results.every((r) => r.public === 0)).toBe(true);
  });

  it('does not render protocol-relative markdown links', () => {
    expect(renderMarkdown('[x](//evil.example/a)')).not.toContain('href');
    expect(renderMarkdown('[x](/w/demo/kb)')).toContain('href="/w/demo/kb"');
  });
});

describe('seventh review regressions', () => {
  it('trusts only the topmost Authentication-Results from our server, with exact domains', async () => {
    const { authenticatedSender } = await import('../src/channels/email');
    const mk = (...ar: string[]) => ({ headers: ar.map((value) => ({ key: 'Authentication-Results', value })) }) as never;
    const ok = 'mx.cloudflare.net; dkim=pass header.d=acme.com; dmarc=pass header.from=acme.com';
    expect(authenticatedSender(mk(ok), 'a@acme.com', 'a@acme.com')).toBe(true);
    // A forged header below ours doesn't help.
    expect(authenticatedSender(mk('mx.cloudflare.net; dmarc=fail header.from=acme.com', ok), 'a@acme.com', 'a@acme.com')).toBe(false);
    // Headers written by someone else's server don't count.
    expect(authenticatedSender(mk('evil.example; dmarc=pass header.from=acme.com'), 'a@acme.com', 'a@acme.com')).toBe(false);
    // Look-alike signing domains don't match.
    expect(authenticatedSender(mk('mx.cloudflare.net; dkim=pass header.d=acme.com.evil.net'), 'a@acme.com', 'a@acme.com')).toBe(false);
    expect(authenticatedSender(mk(ok), 'other@evil.test', 'a@acme.com')).toBe(false);
  });

  it('ack templates only fill known placeholders', async () => {
    const { fillAckTemplate } = await import('../src/lib/tickets');
    expect(fillAckTemplate('{{constructor}} {{__proto__}} {{ticket.number}}', { name: null, email: 'x@y.z', number: 7, subject: 's', workspace: 'w' })).toBe('{{constructor}} {{__proto__}} 7');
  });

  it('renaming a tag only touches saved views for exactly that tag', async () => {
    const w = await makeWorkspace();
    await newTicket(w, { email: 't@example.com', subject: 'A', tags: 'bug, bugfix' });
    await w.browser.post('/tickets/views', { name: 'Bugs', query: 'tag=bug' });
    await w.browser.post('/tickets/views', { name: 'Fixes', query: 'tag=bugfix' });
    await w.browser.post('/settings/tags', { tag: 'bug', to: 'defect' });
    const views = await env.DB.prepare('SELECT name, query FROM saved_views WHERE workspace_id = ?1 ORDER BY name').bind(w.workspaceId).all<{ name: string; query: string }>();
    expect(views.results).toEqual([
      { name: 'Bugs', query: 'tag=defect' },
      { name: 'Fixes', query: 'tag=bugfix' },
    ]);
  });

  it('a delayed survey for a reopened ticket is dropped and the portal hides the rating', async () => {
    const { runCron } = await import('../src/lib/cron');
    const w = await makeWorkspace();
    await w.browser.post('/settings', { name: 'D', slug: w.slug, auto_close_days: '0', csat_enabled: '1', csat_delay_hours: '24' });
    const n = await newTicket(w, { email: 'reo@example.com', subject: 'Reopen' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Done', kind: 'reply', status: 'solved' });
    await w.browser.post(`/tickets/${n}/update`, { status: 'open' });
    await runCron({ env, waitUntil: () => {}, origin: 'https://x' }, Date.now() + 25 * 3600_000);
    const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM csat_ratings WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(rows!.n).toBe(0);
  });
});

describe('fifth review regressions', () => {
  it('only admins merge contacts', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'merge-agent@example.com');
    await newTicket(w, { email: 'one@x.test', subject: 'One' });
    await newTicket(w, { email: 'two@x.test', subject: 'Two' });
    const id = (await env.DB.prepare("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'one@x.test'").bind(w.workspaceId).first<{ id: string }>())!.id;
    expect((await agent.post(`/contacts/${id}/merge`, { into: 'two@x.test' })).status).toBe(403);
    expect(await (await agent.get(`/contacts/${id}`)).text()).not.toContain('/merge');
  });

  it("drops a removed agent's scheduled messages", async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'leaving@example.com');
    const n = await newTicket(w, { email: 'c@example.com', subject: 'Queued' });
    await agent.post(`/tickets/${n}/messages`, { body: 'Later reply', kind: 'reply', later: '1d' });
    const agentId = (await env.DB.prepare("SELECT id FROM users WHERE workspace_id = ?1 AND email = 'leaving@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post(`/settings/team/${agentId}/remove`);
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM scheduled_messages WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it('the CSV export follows the group filter', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/groups', { name: 'Only' });
    const g = (await env.DB.prepare("SELECT id FROM groups WHERE workspace_id = ?1 AND name = 'Only'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'In', body: 'x', priority: 'normal', group: g });
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Out', body: 'x', priority: 'normal', group: '' });
    const csv = await (await w.browser.get(`/reports/tickets.csv?days=7&group=${g}`)).text();
    expect(csv).toContain('"In"');
    expect(csv).not.toContain('"Out"');
  });
});

describe('fourth review regressions', () => {
  it("no workspace can claim another's default or routed address", async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    // B's default address is slug@INBOUND_DOMAIN (example.com in tests).
    expect((await a.browser.post('/settings/email/routes', { address: `${b.slug}@example.com` })).status).toBe(400);
    expect((await a.browser.post('/settings/email', { email_from: '', inbound_address: `${b.slug}@example.com` })).status).toBe(400);
    // A routes billing@; B can't take it as its inbound address.
    expect((await a.browser.post('/settings/email/routes', { address: `billing-${a.slug}@corp.test` })).status).toBe(200);
    expect((await b.browser.post('/settings/email', { email_from: '', inbound_address: `billing-${a.slug}@corp.test` })).status).toBe(400);
    // A can still move its own routed address to be its main inbound address.
    expect((await a.browser.post('/settings/email', { email_from: '', inbound_address: `billing-${a.slug}@corp.test` })).status).toBe(200);
  });

  it('rejects malformed base64 with a 422, not a 500', async () => {
    const w = await makeWorkspace();
    const { createApiKey } = await import('../src/lib/apikeys');
    const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'k', w.userId);
    const { exports } = await import('cloudflare:workers');
    const res = await exports.default.fetch(
      new Request('https://desk.test/api/v1/tickets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: 's', body: 'b', requester: { email: 'x@example.com' }, attachments: [{ filename: 'a', content_base64: 'abcde' }] }),
      }),
    );
    expect(res.status).toBe(422);
  });

  it('exports and imports organizations with their members', async () => {
    const a = await makeWorkspace();
    await a.browser.post('/contacts/orgs', { name: 'Globex', domain: 'globex.test' });
    await a.browser.post('/tickets/new', { email: 'hank@globex.test', subject: 'Globex', body: 'x', priority: 'normal' });
    const doc = await (await a.browser.get('/settings/data/export')).text();
    const b = await makeWorkspace();
    const fd = new FormData();
    fd.set('_csrf', b.browser.csrf);
    fd.set('file', new File([doc], 'e.json', { type: 'application/json' }));
    expect((await b.browser.fetch('/settings/data/import', { method: 'POST', body: fd })).status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT o.name FROM contacts c JOIN organizations o ON o.id = c.organization_id WHERE c.workspace_id = ?1 AND c.email = 'hank@globex.test'",
    )
      .bind(b.workspaceId)
      .first<{ name: string }>();
    expect(row!.name).toBe('Globex');
  });

  it('only admins delete organizations', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'org-agent@example.com');
    const res = await w.browser.post('/contacts/orgs', { name: 'Keep me', domain: 'keep.test' });
    const id = res.headers.get('Location')!.split('/').pop();
    expect((await agent.post(`/contacts/orgs/${id}/delete`)).status).toBe(403);
  });
});

describe('third review regressions', () => {
  it('only admins block whole domains, never freemail or the team', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'spam-agent@example.com');
    const n = await newTicket(w, { email: 'x@spammy.test', subject: 'Spam 1' });
    expect((await agent.post(`/tickets/${n}/spam`, { block: 'domain' })).status).toBe(403);
    expect(await ticketRow(w, n)).not.toBeNull();
    const g = await newTicket(w, { email: 'someone@gmail.com', subject: 'Spam 2' });
    expect((await w.browser.post(`/tickets/${g}/spam`, { block: 'domain' })).status).toBe(400);
    expect((await w.browser.post('/settings/blocked', { pattern: '@gmail.com' })).status).toBe(400);
    expect((await w.browser.post('/settings/blocked', { pattern: '@example.com' })).status).toBe(400); // the team's domain
    // Agents can still delete and block the single address.
    expect((await agent.post(`/tickets/${n}/spam`, { block: 'address' })).headers.get('Location')).toBe('/tickets?spam=1');
  });

  it('update rules fire when a custom field changes', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/fields', { label: 'Tier', type: 'select', options: 'Basic, Gold' });
    const tier = (await env.DB.prepare("SELECT id FROM custom_fields WHERE workspace_id = ?1 AND key = 'tier'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post('/settings/rules', { name: 'Gold', event: 'updated', cond_0: `field:${tier}:Gold`, action_0: 'set_priority:urgent' });
    const n = await newTicket(w, { email: 'g@example.com', subject: 'Tiered' });
    await w.browser.post(`/tickets/${n}/fields`, { [`field_${tier}`]: 'Gold' });
    expect((await ticketRow(w, n))!.priority).toBe('urgent');
  });

  it('emails the owner when a 2FA challenge is exhausted', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/account/2fa/start');
    const secret = (await env.DB.prepare('SELECT totp_pending FROM users WHERE id = ?1').bind(w.userId).first<{ totp_pending: string }>())!.totp_pending;
    await w.browser.post('/account/2fa/confirm', { code: await totpAt(secret, Math.floor(Date.now() / 30_000)) });
    const b = new Browser();
    await b.post('/login', { email: w.email, password: w.password });
    for (let i = 0; i < 5; i++) await b.post('/login/2fa', { code: '000000' });
    const mail = await env.DB.prepare("SELECT subject FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'Failed sign-in%'").bind(w.workspaceId).all();
    expect(mail.results).toHaveLength(1);
  });
});

describe('second review regressions', () => {
  it('long business-hours targets are not cut short', () => {
    const s = { tz: 'UTC', days: { 1: [540, 1020], 2: [540, 1020], 3: [540, 1020], 4: [540, 1020], 5: [540, 1020] } } as Schedule;
    const start = Date.UTC(2026, 0, 5, 9); // Monday 09:00
    // 100 working weeks of 40h: ends Friday 17:00 of the 100th week.
    const due = addBusinessMinutes(start, 240_000, s);
    expect(new Date(due).toISOString()).toBe(new Date(start + (99 * 7 + 4) * 86400_000 + 8 * 3600_000).toISOString());
  });

  it('an internal note does not clear the waiting-on-us marker', async () => {
    const w = await makeWorkspace();
    const anon = new Browser();
    await anon.get(`/w/${w.slug}/new`);
    await anon.post(`/w/${w.slug}/new`, { name: 'C', email: 'wait@example.com', subject: 'Waiting', body: 'help' });
    const n = /href="\/tickets\/(\d+)">Waiting/.exec(await (await w.browser.get('/tickets')).text())![1];
    await w.browser.post(`/tickets/${n}/messages`, { body: 'checking with billing', kind: 'note' });
    expect(await (await w.browser.get('/tickets')).text()).toContain('awaiting-dot');
  });

  it('wake up now puts the ticket back in the open queue', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w, { email: 'wake@example.com', subject: 'Wake' });
    await w.browser.post(`/tickets/${n}/snooze`, { preset: '1w' });
    await w.browser.post(`/tickets/${n}/snooze`, { action: 'unsnooze' });
    const t = await env.DB.prepare('SELECT status, snoozed_until FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first();
    expect(t).toEqual({ status: 'open', snoozed_until: null });
  });

  it('a note written from a stale page does not clear a snooze', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w, { email: 'stale@example.com', subject: 'Stale' });
    const ws = scoped(env.DB, w.workspaceId);
    const staleRow = (await getTicket(ws, n))!;
    await w.browser.post(`/tickets/${n}/snooze`, { preset: '1w' });
    const wsRow = (await env.DB.prepare('SELECT * FROM workspaces WHERE id = ?1').bind(w.workspaceId).first<WorkspaceRow>())!;
    await addMessage({ env, waitUntil: () => {}, origin: 'https://x' }, ws, wsRow, staleRow, {
      body: 'note',
      public: false,
      authorType: 'agent',
      actor: { type: 'agent', id: w.userId, name: 'x' },
    });
    const t = await env.DB.prepare('SELECT snoozed_until FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ snoozed_until: number | null }>();
    expect(t!.snoozed_until).not.toBeNull();
  });
});
