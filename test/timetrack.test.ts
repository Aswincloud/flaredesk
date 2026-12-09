import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { fmtMinutes, parseDuration } from '../src/lib/timetrack';
import { inviteAgent, makeWorkspace } from './helpers';

describe('time tracking', () => {
  it('parses friendly durations', () => {
    expect(parseDuration('45')).toBe(45);
    expect(parseDuration('45m')).toBe(45);
    expect(parseDuration('1h')).toBe(60);
    expect(parseDuration('1h 30m')).toBe(90);
    expect(parseDuration('1.5h')).toBe(90);
    expect(parseDuration('1:05')).toBe(65);
    expect(parseDuration('0')).toBeNull();
    expect(parseDuration('25h')).toBeNull();
    expect(parseDuration('soon')).toBeNull();
    expect(fmtMinutes(95)).toBe('1h 35m');
    expect(fmtMinutes(120)).toBe('2h');
  });

  it('logs time on tickets, totals it, reports it per agent and limits deletes', async () => {
    const w = await makeWorkspace();
    const t = await w.browser.post('/tickets/new', { email: 't@example.com', subject: 'Timed', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    expect((await w.browser.post(`/tickets/${n}/time`, { duration: 'lots' })).status).toBe(400);
    expect((await w.browser.post(`/tickets/${n}/time`, { duration: '1h 15m', note: 'Debugged <login>' })).status).toBe(303);
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('1h 15m');
    expect(page).toContain('Debugged &lt;login&gt;');
    expect(await (await w.browser.get('/reports')).text()).toContain('1h 15m');

    const id = (await env.DB.prepare('SELECT id FROM time_entries WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>())!.id;
    const agent = await inviteAgent(w, `agent-${crypto.randomUUID().slice(0, 8)}@example.com`);
    expect((await agent.post(`/tickets/${n}/time/${id}/delete`)).status).toBe(404);
    expect((await w.browser.post(`/tickets/${n}/time/${id}/delete`)).status).toBe(303);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE workspace_id = ?1').bind(w.workspaceId).first('n')).toBe(0);
  });

  it('is isolated between workspaces', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/tickets/new', { email: 't@example.com', subject: 'A', body: 'x', priority: 'normal' });
    await a.browser.post('/tickets/1/time', { duration: '10m' });
    const id = (await env.DB.prepare('SELECT id FROM time_entries WHERE workspace_id = ?1').bind(a.workspaceId).first<{ id: string }>())!.id;
    await b.browser.post('/tickets/new', { email: 't@example.com', subject: 'B', body: 'x', priority: 'normal' });
    expect((await b.browser.post(`/tickets/1/time/${id}/delete`)).status).toBe(404);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE workspace_id = ?1').bind(a.workspaceId).first('n')).toBe(1);
  });
});
