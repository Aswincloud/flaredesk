import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCron } from '../src/lib/cron';
import { makeWorkspace } from './helpers';

afterEach(() => vi.restoreAllMocks());

describe('sla.breached webhook', () => {
  it('is delivered once when a ticket breaches', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/webhooks', { url: 'https://hooks.example.com/sla', events: 'sla.breached' })).status).toBeLessThan(400);
    await w.browser.post('/tickets/new', { email: 'late@example.com', subject: 'Late', body: 'x', priority: 'normal' });
    await env.DB.prepare('UPDATE tickets SET first_response_due_at = ?2 WHERE workspace_id = ?1').bind(w.workspaceId, Date.now() - 60_000).run();
    const deps = { env, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), origin: 'https://desk.test' };
    await runCron(deps);
    await runCron(deps);
    const rows = await env.DB.prepare("SELECT payload FROM webhook_deliveries WHERE workspace_id = ?1 AND event = 'sla.breached'").bind(w.workspaceId).all<{ payload: string }>();
    expect(rows.results).toHaveLength(1);
    expect(JSON.parse(rows.results[0]!.payload).data).toEqual({ ticket: { id: expect.any(String), number: 1 }, target: 'first response' });
  });
});
