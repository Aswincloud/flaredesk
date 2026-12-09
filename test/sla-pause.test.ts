import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Deps } from '../src/lib/context';
import { runCron } from '../src/lib/cron';
import { scoped } from '../src/lib/db';
import { addMessage, getTicket, slaPause } from '../src/lib/tickets';
import { makeWorkspace } from './helpers';

const deps: Deps = { env, waitUntil: (p) => void p.catch(() => {}), origin: 'https://desk.test' };
const HOUR = 3600_000;

describe('SLA pause while waiting', () => {
  it('pauses on pending/on hold and shifts the target on resume', () => {
    const t0 = 1_000_000;
    expect(slaPause({ sla_paused_at: null, resolution_due_at: t0 + HOUR }, 'pending', t0)).toEqual({ sla_paused_at: t0, resolution_due_at: t0 + HOUR, sla_paused_ms: 0 });
    // pending → on_hold keeps the original pause start
    expect(slaPause({ sla_paused_at: t0, resolution_due_at: t0 + HOUR }, 'on_hold', t0 + 5)).toEqual({ sla_paused_at: t0, resolution_due_at: t0 + HOUR, sla_paused_ms: 0 });
    expect(slaPause({ sla_paused_at: t0, resolution_due_at: t0 + HOUR, sla_paused_ms: HOUR }, 'open', t0 + 2 * HOUR)).toEqual({
      sla_paused_at: null,
      resolution_due_at: t0 + 3 * HOUR,
      sla_paused_ms: 3 * HOUR,
    });
  });

  it('keeps paused tickets out of overdue and breaches, and resumes on a customer reply', async () => {
    const w = await makeWorkspace();
    const ws = scoped(env.DB, w.workspaceId);
    await w.browser.post('/tickets/new', { email: 'wait@example.com', subject: 'Waiting', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/1/messages', { body: 'Can you send a screenshot?', kind: 'reply', status: 'pending' });
    let t = (await getTicket(ws, 1))!;
    expect(t.status).toBe('pending');
    expect(t.sla_paused_at).toBeGreaterThan(0);
    expect(await (await w.browser.get('/tickets/1')).text()).toContain('SLA paused');

    // The target passes while we wait on the customer: not overdue, no breach.
    await ws.run('UPDATE tickets SET resolution_due_at = ?2, sla_paused_at = ?3 WHERE workspace_id = ?1', Date.now() - HOUR, Date.now() - 3 * HOUR);
    await runCron(deps);
    t = (await getTicket(ws, 1))!;
    expect(t.sla_breached_at).toBeNull();
    expect(await (await w.browser.get('/tickets?q=is%3Aoverdue')).text()).not.toContain('Waiting');

    // The customer answers: back to open, target pushed out by the ~3h wait.
    const before = t.resolution_due_at!;
    const workspace = (await ws.first<any>('SELECT * FROM workspaces WHERE workspace_id = ?1'))!;
    await addMessage(deps, ws, workspace, t, { body: 'Here it is', public: true, authorType: 'contact', actor: { type: 'contact', name: 'wait@example.com' } });
    t = (await getTicket(ws, 1))!;
    expect(t.status).toBe('open');
    expect(t.sla_paused_at).toBeNull();
    expect(t.resolution_due_at! - before).toBeGreaterThanOrEqual(3 * HOUR - 60_000);
    expect(t.resolution_due_at!).toBeGreaterThan(Date.now());

    // A later priority change recomputes targets but keeps the waiting credit.
    const credit = t.sla_paused_ms!;
    expect(credit).toBeGreaterThanOrEqual(3 * HOUR - 60_000);
    await w.browser.post('/tickets/1/update', { priority: 'high' });
    const high = (await getTicket(ws, 1))!;
    const policy = (await ws.first<{ resolution_minutes: number }>("SELECT resolution_minutes FROM sla_policies WHERE workspace_id = ?1 AND priority = 'high'"))!;
    expect(high.resolution_due_at).toBe(high.created_at + policy.resolution_minutes * 60_000 + credit);
  });

  it('ignores status: in the board search', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Board pending one', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/1/update', { status: 'pending' });
    const html = await (await w.browser.get('/tickets/board?q=status%3Aopen+board')).text();
    expect(html.split('Board pending one').length - 1).toBe(1);
  });
});
