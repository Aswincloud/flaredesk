import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { matches, validateRule } from '../src/lib/rules';
import type { TicketRow } from '../src/lib/tickets';
import { Browser, inviteAgent, makeWorkspace } from './helpers';

const ticket = { subject: 'Invoice overdue', channel: 'email', priority: 'normal', status: 'new', group_id: null, assignee_id: null } as unknown as TicketRow;

describe('rule logic', () => {
  it('matches all conditions (AND), case-insensitively', () => {
    const ctx = { ticket, tags: ['billing'], requesterEmail: 'Ann@BigCorp.com', firstMessage: 'Please send a REFUND' };
    expect(matches([], ctx)).toBe(true);
    expect(matches([{ field: 'subject_contains', value: 'invoice' }, { field: 'requester_domain', value: 'bigcorp.com' }], ctx)).toBe(true);
    expect(matches([{ field: 'body_contains', value: 'refund' }, { field: 'has_tag', value: 'billing' }, { field: 'unassigned', value: '' }], ctx)).toBe(true);
    expect(matches([{ field: 'subject_contains', value: 'invoice' }, { field: 'channel', value: 'web' }], ctx)).toBe(false);
    // Domain must match the whole domain, not a suffix of another one.
    expect(matches([{ field: 'requester_domain', value: 'corp.com' }], ctx)).toBe(false);
  });

  it('validates rules', () => {
    const ctx = { members: [{ id: 'u1', name: 'Ann', email: 'a@x', role: 'agent' as const }], groups: [] };
    expect(validateRule({ name: '', event: 'created', conditions: [], actions: [] }, ctx)).toContain('Name');
    expect(validateRule({ name: 'x', event: 'created', conditions: [], actions: [] }, ctx)).toContain('at least one action');
    expect(validateRule({ name: 'x', event: 'created', conditions: [], actions: [{ type: 'assign', value: 'nope' }] }, ctx)).toContain('agent');
    expect(validateRule({ name: 'x', event: 'updated', conditions: [{ field: 'body_contains', value: 'a' }], actions: [{ type: 'add_tag', value: 'A b' }] }, ctx)).toContain('created');
    expect(validateRule({ name: 'x', event: 'created', conditions: [{ field: 'requester_domain', value: '@Big.com' }], actions: [{ type: 'add_tag', value: 'A b' }] }, ctx)).toEqual({
      name: 'x',
      event: 'created',
      idleHours: null,
      conditions: [{ field: 'requester_domain', value: 'big.com' }],
      actions: [{ type: 'add_tag', value: 'a-b' }],
    });
  });
});

describe('rules on custom fields', () => {
  it('routes web-form tickets by a dropdown field', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/fields', { label: 'Topic', type: 'select', options: 'Billing, Technical', public: '1' });
    const topic = (await env.DB.prepare("SELECT id FROM custom_fields WHERE workspace_id = ?1 AND key = 'topic'").bind(w.workspaceId).first<{ id: string }>())!.id;
    const res = await w.browser.post('/settings/rules', { name: 'Billing topic', event: 'created', cond_0: `field:${topic}:Billing`, action_0: 'add_tag', action_0_text: 'billing', action_1: 'set_priority:high' });
    expect(res.status).toBe(303);
    expect(await (await w.browser.get('/settings/rules')).text()).toContain('Topic is “Billing”');
    expect((await w.browser.post('/settings/rules', { name: 'Bad', event: 'created', cond_0: 'field:nope:Billing', action_0: 'set_priority:high' })).status).toBe(400);

    const submit = async (subject: string, value: string) => {
      const anon = new Browser();
      await anon.get(`/w/${w.slug}/new`);
      await anon.post(`/w/${w.slug}/new`, { name: 'C', email: 'c@example.com', subject, body: 'x', [`field_${topic}`]: value });
      return env.DB.prepare('SELECT id, priority FROM tickets WHERE workspace_id = ?1 AND subject = ?2').bind(w.workspaceId, subject).first<{ id: string; priority: string }>();
    };
    const billing = (await submit('Invoice', 'Billing'))!;
    expect(billing.priority).toBe('high');
    const tags = await env.DB.prepare('SELECT tag FROM ticket_tags WHERE workspace_id = ?1 AND ticket_id = ?2').bind(w.workspaceId, billing.id).all<{ tag: string }>();
    expect(tags.results.map((t) => t.tag)).toEqual(['billing']);
    expect((await submit('Crash', 'Technical'))!.priority).toBe('normal');
  });
});

describe('rules engine', () => {
  it('applies create rules on every channel and update rules without looping', async () => {
    const w = await makeWorkspace();
    const create = await w.browser.post('/settings/rules', {
      name: 'VIP',
      event: 'created',
      cond_0: 'requester_domain',
      cond_0_text: 'bigcorp.com',
      action_0: 'set_priority:urgent',
      action_1: 'add_tag',
      action_1_text: 'vip',
      action_2: 'add_note',
      action_2_text: 'VIP customer, answer within the hour.',
    });
    expect(create.status).toBe(303);
    await w.browser.post('/settings/rules', { name: 'Waiting', event: 'updated', cond_0: 'status:pending', action_0: 'add_tag', action_0_text: 'waiting' });

    const t = await w.browser.post('/tickets/new', { email: 'ceo@bigcorp.com', subject: 'Help', body: 'x', priority: 'low' });
    const n = t.headers.get('Location')!.split('/').pop();
    const row = await env.DB.prepare('SELECT id, priority FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ id: string; priority: string }>();
    expect(row!.priority).toBe('urgent');
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('VIP customer, answer within the hour.');
    expect(page).toContain('Rule: VIP');

    // Non-matching requester is untouched.
    const other = await w.browser.post('/tickets/new', { email: 'joe@small.com', subject: 'Hi', body: 'x', priority: 'low' });
    const on = other.headers.get('Location')!.split('/').pop();
    const orow = await env.DB.prepare('SELECT priority FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, on).first<{ priority: string }>();
    expect(orow!.priority).toBe('low');

    await w.browser.post(`/tickets/${n}/update`, { status: 'pending' });
    const tags = await env.DB.prepare('SELECT tag FROM ticket_tags WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY tag').bind(w.workspaceId, row!.id).all<{ tag: string }>();
    expect(tags.results.map((r) => r.tag)).toEqual(['vip', 'waiting']);
    const counts = await env.DB.prepare('SELECT name, run_count FROM rules WHERE workspace_id = ?1 ORDER BY name').bind(w.workspaceId).all<{ name: string; run_count: number }>();
    expect(counts.results).toEqual([
      { name: 'VIP', run_count: 1 },
      { name: 'Waiting', run_count: 1 },
    ]);

    // Paused rules don't run.
    const vip = (await env.DB.prepare("SELECT id FROM rules WHERE workspace_id = ?1 AND name = 'VIP'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post(`/settings/rules/${vip}/toggle`);
    const t3 = await w.browser.post('/tickets/new', { email: 'cfo@bigcorp.com', subject: 'Again', body: 'x', priority: 'low' });
    const n3 = t3.headers.get('Location')!.split('/').pop();
    const r3 = await env.DB.prepare('SELECT priority FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n3).first<{ priority: string }>();
    expect(r3!.priority).toBe('low');
  });

  it('keeps rules per workspace', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/settings/rules', { name: 'A rule', event: 'created', action_0: 'set_priority:high' });
    const id = (await env.DB.prepare('SELECT id FROM rules WHERE workspace_id = ?1').bind(a.workspaceId).first<{ id: string }>())!.id;
    expect((await b.browser.post(`/settings/rules/${id}/toggle`)).status).toBe(404);
    expect((await b.browser.post(`/settings/rules/${id}/delete`)).status).toBe(404);
    const t = await b.browser.post('/tickets/new', { email: 'x@example.com', subject: 'B', body: 'x', priority: 'low' });
    const n = t.headers.get('Location')!.split('/').pop();
    const r = await env.DB.prepare('SELECT priority FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(b.workspaceId, n).first<{ priority: string }>();
    expect(r!.priority).toBe('low');
  });

  it('match the requester organization (VIP customers)', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/contacts/orgs', { name: 'Acme VIP', domain: 'acme-vip.test' })).status).toBe(303);
    const org = (await env.DB.prepare("SELECT id FROM organizations WHERE workspace_id = ?1 AND name = 'Acme VIP'").bind(w.workspaceId).first<{ id: string }>())!.id;
    const other = await makeWorkspace();
    await other.browser.post('/contacts/orgs', { name: 'Theirs', domain: 'theirs.test' });
    const foreign = (await env.DB.prepare("SELECT id FROM organizations WHERE workspace_id = ?1").bind(other.workspaceId).first<{ id: string }>())!.id;
    expect((await w.browser.post('/settings/rules', { name: 'Bad org', event: 'created', cond_0: `organization:${foreign}`, action_0: 'set_priority:urgent' })).status).toBe(400);
    expect((await w.browser.post('/settings/rules', { name: 'VIP', event: 'created', cond_0: `organization:${org}`, action_0: 'set_priority:urgent' })).status).toBe(303);
    expect(await (await w.browser.get('/settings/rules')).text()).toContain('organization is “Acme VIP”');
    await w.browser.post('/tickets/new', { email: 'boss@acme-vip.test', subject: 'VIP', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'joe@elsewhere.test', subject: 'Regular', body: 'x', priority: 'normal' });
    const rows = await env.DB.prepare('SELECT subject, priority FROM tickets WHERE workspace_id = ?1 ORDER BY number').bind(w.workspaceId).all();
    expect(rows.results).toEqual([
      { subject: 'VIP', priority: 'urgent' },
      { subject: 'Regular', priority: 'normal' },
    ]);
  });

  it('run escalation rules when a ticket breaches its SLA', async () => {
    const { runCron } = await import('../src/lib/cron');
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/rules', { name: 'Escalate', event: 'breached', action_0: 'set_priority:urgent', action_1: 'add_tag', action_1_text: 'escalated' })).status).toBe(303);
    expect(await (await w.browser.get('/settings/rules')).text()).toContain('on SLA breach');
    await w.browser.post('/tickets/new', { email: 'late@example.com', subject: 'Late one', body: 'x', priority: 'normal' });
    await env.DB.prepare('UPDATE tickets SET first_response_due_at = ?2 WHERE workspace_id = ?1').bind(w.workspaceId, Date.now() - 60_000).run();
    await runCron({ env, waitUntil: (p) => void p.catch(() => {}), origin: 'https://desk.test' });
    const t = await env.DB.prepare('SELECT priority, sla_breached_at FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ priority: string; sla_breached_at: number }>();
    expect(t!.priority).toBe('urgent');
    const tags = await env.DB.prepare('SELECT tag FROM ticket_tags WHERE workspace_id = ?1').bind(w.workspaceId).all<{ tag: string }>();
    expect(tags.results.map((r) => r.tag)).toContain('escalated');
  });

  it('runs time-based rules once per quiet spell', async () => {
    const { runCron } = await import('../src/lib/cron');
    const deps = { env, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), origin: 'https://desk.test' };
    const w = await makeWorkspace();
    // Hours are required and bounded.
    expect((await w.browser.post('/settings/rules', { name: 'Nudge', event: 'idle', cond_0: 'status:pending', action_0: 'add_tag', action_0_text: 'stale' })).status).toBe(400);
    expect((await w.browser.post('/settings/rules', { name: 'Nudge', event: 'idle', idle_hours: '9999', cond_0: 'status:pending', action_0: 'add_tag', action_0_text: 'stale' })).status).toBe(400);
    expect(
      (
        await w.browser.post('/settings/rules', {
          name: 'Nudge',
          event: 'idle',
          idle_hours: '48',
          cond_0: 'status:pending',
          action_0: 'add_tag',
          action_0_text: 'stale',
          action_1: 'add_note',
          action_1_text: 'Customer has been quiet for 2 days.',
        })
      ).status,
    ).toBe(303);
    expect(await (await w.browser.get('/settings/rules')).text()).toContain('after 48h quiet');
    await w.browser.post('/tickets/new', { email: 'quiet@example.com', subject: 'Waiting', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'busy@example.com', subject: 'Open one', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/1/update', { status: 'pending' });
    await w.browser.post('/tickets/2/update', { status: 'open' });
    const start = Date.now();
    await env.DB.prepare('UPDATE tickets SET updated_at = ?2 WHERE workspace_id = ?1').bind(w.workspaceId, start - 49 * 3_600_000).run();
    const notes = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.workspace_id = ?1 AND t.number = 1 AND m.body_text LIKE 'Customer has been quiet%'").bind(w.workspaceId).first<{ n: number }>())!.n;

    expect((await runCron(deps, start)).idleRules).toBe(1);
    expect(await notes()).toBe(1);
    const tags = await env.DB.prepare('SELECT t.number, g.tag FROM ticket_tags g JOIN tickets t ON t.id = g.ticket_id WHERE g.workspace_id = ?1').bind(w.workspaceId).all();
    expect(tags.results).toEqual([{ number: 1, tag: 'stale' }]);

    // Still quiet days later: the rule's own note is not "activity", and it does not repeat.
    expect((await runCron(deps, start + 100 * 3_600_000)).idleRules).toBe(0);
    expect(await notes()).toBe(1);

    // New activity starts a new quiet spell, which fires again once it is long enough.
    await env.DB.prepare('UPDATE tickets SET updated_at = ?2 WHERE workspace_id = ?1 AND number = 1').bind(w.workspaceId, start + 101 * 3_600_000).run();
    expect((await runCron(deps, start + 120 * 3_600_000)).idleRules).toBe(0);
    expect((await runCron(deps, start + 150 * 3_600_000)).idleRules).toBe(1);
    expect(await notes()).toBe(2);
  });

  it('edits a rule in place with the form prefilled', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/rules', { name: 'Billing', event: 'created', cond_0: 'subject_contains', cond_0_text: 'invoice', cond_1: 'priority:low', action_0: 'add_tag', action_0_text: 'billing' });
    const id = (await env.DB.prepare('SELECT id FROM rules WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>())!.id;
    const form = await (await w.browser.get(`/settings/rules/${id}/edit`)).text();
    expect(form).toContain('Edit rule “Billing”');
    expect(form).toContain(`action="/settings/rules/${id}"`);
    expect(form).toMatch(/<option value="subject_contains" selected="">/);
    expect(form).toContain('value="invoice"');
    expect(form).toMatch(/<option value="priority:low" selected="">/);
    expect(form).toMatch(/<option value="add_tag" selected="">/);
    expect(form).toContain('value="billing"');

    // Invalid edits re-render the edit form; valid ones replace the rule.
    expect((await w.browser.post(`/settings/rules/${id}`, { name: '', event: 'created', action_0: 'add_tag', action_0_text: 'x' })).status).toBe(400);
    expect((await w.browser.post(`/settings/rules/${id}`, { name: 'Billing v2', event: 'idle', idle_hours: '12', cond_0: 'status:pending', action_0: 'set_priority:high' })).status).toBe(303);
    const r = await env.DB.prepare('SELECT name, event, idle_hours, conditions, actions FROM rules WHERE workspace_id = ?1').bind(w.workspaceId).first();
    expect(r).toEqual({
      name: 'Billing v2',
      event: 'idle',
      idle_hours: 12,
      conditions: JSON.stringify([{ field: 'status', value: 'pending' }]),
      actions: JSON.stringify([{ type: 'set_priority', value: 'high' }]),
    });
    const copy = await (await w.browser.get(`/settings/rules/${id}/copy`)).text();
    expect(copy).toContain('action="/settings/rules" class="stack"');
    expect(copy).toContain('value="Copy of Billing v2"');
    expect((await w.browser.post('/settings/rules', { name: 'Copy of Billing v2', event: 'idle', idle_hours: '12', cond_0: 'status:pending', action_0: 'set_priority:high' })).status).toBe(303);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM rules WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>())!.n).toBe(2);
    expect((await w.browser.get('/settings/rules/nope/edit')).status).toBe(404);
    expect((await w.browser.post('/settings/rules/nope', { name: 'x', event: 'created', action_0: 'set_priority:high' })).status).toBe(404);
    const agent = await inviteAgent(w, 'rules-agent@example.com');
    expect((await agent.post(`/settings/rules/${id}`, { name: 'Hijack', event: 'created', action_0: 'set_priority:low' })).status).toBe(403);
  });

  it('removes tags when a rule says so', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/rules', { name: 'Untag', event: 'updated', cond_0: 'status:open', action_0: 'remove_tag', action_0_text: '' })).status).toBe(400);
    expect((await w.browser.post('/settings/rules', { name: 'Untag', event: 'updated', cond_0: 'status:open', action_0: 'remove_tag', action_0_text: 'Nudged' })).status).toBe(303);
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'One', body: 'x', priority: 'normal', tags: 'nudged, vip' });
    await w.browser.post('/tickets/1/update', { tags: 'nudged, vip' });
    await w.browser.post('/tickets/1/update', { status: 'open' });
    const tags = await env.DB.prepare('SELECT tag FROM ticket_tags WHERE workspace_id = ?1 ORDER BY tag').bind(w.workspaceId).all<{ tag: string }>();
    expect(tags.results.map((r) => r.tag)).toEqual(['vip']);
  });

  it('reorders rules, and the lower rule wins', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/rules', { name: 'Make high', event: 'created', action_0: 'set_priority:high' });
    await w.browser.post('/settings/rules', { name: 'Make low', event: 'created', action_0: 'set_priority:low' });
    const order = async () => (await env.DB.prepare('SELECT name FROM rules WHERE workspace_id = ?1 ORDER BY position, created_at').bind(w.workspaceId).all<{ name: string }>()).results.map((r) => r.name);
    expect(await order()).toEqual(['Make high', 'Make low']);
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'One', body: 'x', priority: 'normal' });

    const low = (await env.DB.prepare("SELECT id FROM rules WHERE workspace_id = ?1 AND name = 'Make low'").bind(w.workspaceId).first<{ id: string }>())!.id;
    expect((await w.browser.post(`/settings/rules/${low}/move`, { dir: 'up' })).status).toBe(303);
    expect(await order()).toEqual(['Make low', 'Make high']);
    // Already at the top: nothing changes.
    await w.browser.post(`/settings/rules/${low}/move`, { dir: 'up' });
    expect(await order()).toEqual(['Make low', 'Make high']);
    await w.browser.post('/tickets/new', { email: 'b@example.com', subject: 'Two', body: 'x', priority: 'normal' });
    const p = await env.DB.prepare('SELECT priority FROM tickets WHERE workspace_id = ?1 ORDER BY number').bind(w.workspaceId).all<{ priority: string }>();
    expect(p.results.map((r) => r.priority)).toEqual(['low', 'high']);
    expect((await w.browser.post('/settings/rules/nope/move', { dir: 'up' })).status).toBe(404);
  });

  it('can email the requester as the workspace without counting as a first response', async () => {
    const { runCron } = await import('../src/lib/cron');
    const deps = { env, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), origin: 'https://desk.test' };
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/rules', { name: 'Nudge', event: 'idle', idle_hours: '24', action_0: 'send_reply', action_0_text: '' })).status).toBe(400);
    expect(
      (
        await w.browser.post('/settings/rules', {
          name: 'Secret internal rule name',
          event: 'idle',
          idle_hours: '24',
          cond_0: 'status:pending',
          action_0: 'send_reply',
          action_0_text: 'Hi {{requester.first_name}}, any news on #{{ticket.number}}?',
        })
      ).status,
    ).toBe(303);
    await w.browser.post('/tickets/new', { email: 'ann.quiet@example.com', name: 'Ann Quiet', subject: 'Waiting', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/1/update', { status: 'pending' });
    await env.DB.prepare('UPDATE tickets SET updated_at = ?2 WHERE workspace_id = ?1').bind(w.workspaceId, Date.now() - 25 * 3_600_000).run();
    expect((await runCron(deps)).idleRules).toBe(1);

    const mail = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'ann.quiet@example.com' AND body_text LIKE '%any news%'").bind(w.workspaceId).all<{ body_text: string }>();
    expect(mail.results).toHaveLength(1);
    expect(mail.results[0]!.body_text).toMatch(/^Hi (Ann|there), any news on #1\?/);
    const msg = await env.DB.prepare("SELECT author_name, public FROM messages WHERE workspace_id = ?1 AND body_text LIKE '%any news%'").bind(w.workspaceId).first<{ author_name: string; public: number }>();
    expect(msg).toEqual({ author_name: expect.stringMatching(/^Workspace /), public: 1 });
    const t = await env.DB.prepare('SELECT first_responded_at, status FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first();
    expect(t).toEqual({ first_responded_at: null, status: 'pending' });
    const audit = await env.DB.prepare("SELECT actor_name FROM audit_log WHERE workspace_id = ?1 AND action = 'rule.reply'").bind(w.workspaceId).first<{ actor_name: string }>();
    expect(audit!.actor_name).toContain('Secret internal rule name');
  });
});
