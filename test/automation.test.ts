import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTriage, triage } from '../src/lib/ai';
import type { Deps } from '../src/lib/context';
import { runCron } from '../src/lib/cron';
import { scoped } from '../src/lib/db';
import { createTicket, getTicket } from '../src/lib/tickets';
import { attemptDelivery, signPayload } from '../src/lib/webhooks';
import { BASE, makeWorkspace } from './helpers';

const deps: Deps = { env, waitUntil: (p) => void p.catch(() => {}), origin: 'https://desk.test' };
const HOUR = 3600_000;

async function ws0() {
  const w = await makeWorkspace();
  const ws = scoped(env.DB, w.workspaceId);
  const workspace = (await ws.first<any>('SELECT * FROM workspaces WHERE workspace_id = ?1'))!;
  return { w, ws, workspace };
}

afterEach(() => vi.restoreAllMocks());

describe('SLA', () => {
  it('computes due times from per-priority policies and recomputes on priority change', async () => {
    const { w, ws, workspace } = await ws0();
    await ws.run("UPDATE sla_policies SET first_response_minutes = 30, resolution_minutes = 120 WHERE workspace_id = ?1 AND priority = 'urgent'");
    const { ticket } = await createTicket(deps, ws, workspace, { subject: 's', body: 'b', channel: 'api', contact: { email: 'p@example.com' }, actor: { type: 'api' } });
    expect(ticket.first_response_due_at! - ticket.created_at).toBe(8 * 60 * 60_000); // normal default
    await w.browser.post(`/tickets/${ticket.number}/update`, { priority: 'urgent' });
    const t = (await getTicket(ws, ticket.number))!;
    expect(t.first_response_due_at! - t.created_at).toBe(30 * 60_000);
    expect(t.resolution_due_at! - t.created_at).toBe(120 * 60_000);
  });

  it('cron marks breaches once, audits and notifies; list shows overdue', async () => {
    const { w, ws, workspace } = await ws0();
    const { ticket } = await createTicket(deps, ws, workspace, { subject: 'Slow one', body: 'b', channel: 'api', contact: { email: 'q@example.com' }, priority: 'urgent', actor: { type: 'api' } });
    const later = ticket.created_at + 2 * HOUR;
    const r1 = await runCron(deps, later);
    expect(r1.breached).toBeGreaterThanOrEqual(1);
    const t = (await getTicket(ws, ticket.number))!;
    expect(t.sla_breached_at).toBe(later);
    const audit = await ws.all("SELECT * FROM audit_log WHERE workspace_id = ?1 AND action = 'sla.breached'");
    expect(audit).toHaveLength(1);
    const mail = await ws.all<{ to_addr: string }>("SELECT to_addr FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'SLA breached%'");
    expect(mail.map((m) => m.to_addr)).toEqual([w.email]);
    await runCron(deps, later + HOUR);
    expect(await ws.all("SELECT * FROM audit_log WHERE workspace_id = ?1 AND action = 'sla.breached'")).toHaveLength(1);

    // Overdue badge in the list (real clock is past due only if we move the target).
    await ws.run('UPDATE tickets SET first_response_due_at = 1 WHERE workspace_id = ?1 AND id = ?2', ticket.id);
    const list = await (await w.browser.get('/tickets')).text();
    expect(list).toContain('sla-overdue');
  });
});

describe('automations', () => {
  it('auto-closes solved tickets after N days', async () => {
    const { ws, workspace } = await ws0();
    const { ticket } = await createTicket(deps, ws, workspace, { subject: 's', body: 'b', channel: 'api', contact: { email: 'r@example.com' }, actor: { type: 'api' } });
    await ws.run("UPDATE tickets SET status = 'solved', solved_at = ?2 WHERE workspace_id = ?1 AND id = ?3", ticket.created_at, ticket.id);
    await runCron(deps, ticket.created_at + 3 * 24 * HOUR);
    expect((await getTicket(ws, ticket.number))!.status).toBe('solved');
    await runCron(deps, ticket.created_at + 5 * 24 * HOUR);
    expect((await getTicket(ws, ticket.number))!.status).toBe('closed');
  });

  it('parses AI triage output defensively', () => {
    expect(parseTriage('Sure! {"priority":"high","tags":["Billing","refund!"],"summary":"Wants a refund"} hope that helps')).toEqual({
      priority: 'high',
      tags: ['billing', 'refund'],
      summary: 'Wants a refund',
    });
    expect(parseTriage('{"priority":"critical","summary":"x"}')!.priority).toBeNull();
    expect(parseTriage('no json here')).toBeNull();
    expect(parseTriage('{"summary": ""}')).toBeNull();
  });

  it('adds an AI triage internal note when the binding exists, and skips cleanly without it', async () => {
    const { ws, workspace } = await ws0();
    const { ticket } = await createTicket(deps, ws, workspace, { subject: 'Refund', body: 'I was charged twice', channel: 'api', contact: { email: 's@example.com' }, actor: { type: 'api' } });
    expect(await triage(deps, ws, ticket, 'x')).toBeNull(); // no AI binding in tests
    const fakeAi = { run: async () => ({ response: '{"priority":"high","tags":["billing"],"summary":"Double charge"}' }) };
    const withAi: Deps = { ...deps, env: { ...env, AI: fakeAi as unknown as Ai } };
    const t = await triage(withAi, ws, ticket, 'I was charged twice');
    expect(t!.summary).toBe('Double charge');
    const note = await ws.first<{ public: number; body_text: string }>("SELECT * FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND author_type = 'system'", ticket.id);
    expect(note!.public).toBe(0);
    expect(note!.body_text).toContain('Double charge');
    // Suggestion only: the ticket itself is unchanged.
    expect((await getTicket(ws, ticket.number))!.priority).toBe('normal');
  });
});

describe('AI reply suggestions', () => {
  it('drafts from the thread and articles, in the workspace language, only with a binding', async () => {
    const { suggestReply } = await import('../src/lib/ai');
    let prompt = '';
    const fakeAi = {
      run: async (_m: string, input: { prompt: string }) => {
        prompt = input.prompt;
        return { response: 'Reply: Hallo! Bitte setzen Sie Ihr Passwort zurück.' };
      },
    } as unknown as Ai;
    const ctx = {
      subject: 'Login',
      thread: [{ from: 'Customer', text: 'I cannot log in' }],
      articles: [{ title: 'Reset your password', body: 'Click Forgot password' }],
      workspace: 'Acme',
      locale: 'de',
      agent: 'Ada',
    };
    expect(await suggestReply(undefined, ctx)).toBeNull();
    expect(await suggestReply(fakeAi, ctx)).toBe('Hallo! Bitte setzen Sie Ihr Passwort zurück.');
    expect(prompt).toContain('in German');
    expect(prompt).toContain('Reset your password');
    expect(prompt).toContain('Customer: I cannot log in');
  });

  it('hides the button and answers 503 without the AI binding', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/tickets/new', { email: 'ai@example.com', subject: 'AI?', body: 'x', priority: 'normal' });
    const n = res.headers.get('Location')!.split('/').pop();
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).not.toContain('ai-suggest');
    const r = await w.browser.fetch(`/tickets/${n}/suggest`, { method: 'POST', headers: { 'X-CSRF-Token': w.browser.csrf } });
    expect(r.status).toBe(503);
  });
});

describe('webhooks', () => {
  it('signs deliveries, records them and retries with backoff', async () => {
    const { ws, workspace } = await ws0();
    await ws.run(
      "INSERT INTO webhooks (workspace_id, id, url, secret, events, active, created_at) VALUES (?1, 'wh1-' || ?1, 'https://hooks.example.com/x', 'shh', 'ticket.created,message.created', 1, 0)",
    );
    const calls: Request[] = [];
    let fail = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      calls.push(req.clone());
      return new Response('ok', { status: fail ? 500 : 200 });
    });
    const pending: Promise<unknown>[] = [];
    const d: Deps = { ...deps, waitUntil: (p) => void pending.push(p) };
    await createTicket(d, ws, workspace, { subject: 'hook me', body: 'b', channel: 'api', contact: { email: 't@example.com' }, actor: { type: 'api' } });
    await Promise.all(pending);
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    const body = await req.text();
    expect(req.headers.get('X-Flaredesk-Event')).toBe('ticket.created');
    const ts = req.headers.get('X-Flaredesk-Timestamp')!;
    expect(req.headers.get('X-Flaredesk-Signature')).toBe(await signPayload('shh', ts, body));
    expect(JSON.parse(body).data.ticket.subject).toBe('hook me');

    const del = (await ws.first<{ id: string; status: string; attempts: number; next_attempt_at: number }>('SELECT * FROM webhook_deliveries WHERE workspace_id = ?1'))!;
    expect(del).toMatchObject({ status: 'pending', attempts: 1 });
    expect(del.next_attempt_at).toBeGreaterThan(Date.now());
    fail = false;
    await ws.run('UPDATE webhook_deliveries SET next_attempt_at = 0 WHERE workspace_id = ?1');
    await runCron(deps);
    const after = (await ws.first<{ status: string; attempts: number; response_code: number }>('SELECT * FROM webhook_deliveries WHERE workspace_id = ?1'))!;
    expect(after).toMatchObject({ status: 'success', attempts: 2, response_code: 200 });
    expect(await attemptDelivery(ws, del.id)).toBe('skipped');
  });
});

describe('data retention', () => {
  it('deletes closed tickets older than the retention period, nothing else', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings', { name: 'R', slug: w.slug, auto_close_days: '4', retention_days: '10' })).status).toBe(400);
    expect((await w.browser.post('/settings', { name: 'R', slug: w.slug, auto_close_days: '4', retention_days: '30' })).status).toBe(303);
    for (const subject of ['Old closed', 'Old solved', 'New closed']) {
      await w.browser.post('/tickets/new', { email: 'r@example.com', subject, body: 'x', priority: 'normal' });
    }
    const old = Date.now() - 40 * 86400_000;
    await env.DB.prepare("UPDATE tickets SET status = 'closed', updated_at = ?2 WHERE workspace_id = ?1 AND subject = 'Old closed'").bind(w.workspaceId, old).run();
    await env.DB.prepare("UPDATE tickets SET status = 'solved', updated_at = ?2, solved_at = ?2 WHERE workspace_id = ?1 AND subject = 'Old solved'").bind(w.workspaceId, old).run();
    await env.DB.prepare("UPDATE tickets SET status = 'closed' WHERE workspace_id = ?1 AND subject = 'New closed'").bind(w.workspaceId).run();
    // Turn auto-close off so 'Old solved' stays solved for this check.
    await env.DB.prepare('UPDATE workspaces SET auto_close_days = 0 WHERE id = ?1').bind(w.workspaceId).run();
    await runCron(deps);
    const left = await env.DB.prepare('SELECT subject FROM tickets WHERE workspace_id = ?1 ORDER BY subject').bind(w.workspaceId).all<{ subject: string }>();
    expect(left.results.map((r) => r.subject)).toEqual(['New closed', 'Old solved']);
  });
});

describe('SLA warnings', () => {
  it('warns the assignee once per due time, shortly before it', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'warn@example.com', subject: 'Warn me', body: 'x', priority: 'urgent', assignee: w.userId });
    const ws = scoped(env.DB, w.workspaceId);
    const t = (await ws.first<{ id: string; first_response_due_at: number }>("SELECT id, first_response_due_at FROM tickets WHERE workspace_id = ?1 AND subject = 'Warn me'"))!;
    const count = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = ?1 AND kind = 'sla' AND text LIKE 'First response due in%'").bind(w.workspaceId).first<{ n: number }>())!.n;
    await runCron(deps, t.first_response_due_at - 2 * 3600_000); // too early
    expect(await count()).toBe(0);
    await runCron(deps, t.first_response_due_at - 20 * 60_000);
    expect(await count()).toBe(1);
    await runCron(deps, t.first_response_due_at - 10 * 60_000); // same due time: no repeat
    expect(await count()).toBe(1);
    const mail = await env.DB.prepare("SELECT subject FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'First response due in%'").bind(w.workspaceId).all();
    expect(mail.results).toHaveLength(1);
  });
});

describe('live updates', () => {
  it('pushes events to connected agents over a WebSocket', async () => {
    const { w, ws, workspace } = await ws0();
    const res = await exports.default.fetch(
      new Request(BASE + '/live', { headers: { Upgrade: 'websocket', Cookie: w.browser.cookieHeader() } }),
    );
    expect(res.status).toBe(101);
    const sock = res.webSocket!;
    sock.accept();
    const got = new Promise<string>((resolve) => sock.addEventListener('message', (e) => resolve(e.data as string)));
    const pending: Promise<unknown>[] = [];
    await createTicket({ ...deps, waitUntil: (p) => void pending.push(p) }, ws, workspace, { subject: 'live!', body: 'b', channel: 'api', contact: { email: 'u@example.com' }, actor: { type: 'api' } });
    await Promise.all(pending);
    const msg = JSON.parse(await got);
    expect(msg.type).toBe('ticket.created');
    sock.close();
    // Anonymous users can't subscribe.
    const anon = await exports.default.fetch(new Request(BASE + '/live', { headers: { Upgrade: 'websocket' } }), { redirect: 'manual' } as any);
    expect(anon.status).not.toBe(101);
  });
});
