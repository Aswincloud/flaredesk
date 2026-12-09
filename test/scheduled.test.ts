import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runCron } from '../src/lib/cron';
import { makeWorkspace, type TestWorkspace } from './helpers';

const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };

async function ticket(w: TestWorkspace) {
  const res = await w.browser.post('/tickets/new', { email: 'later@example.com', subject: 'Later', body: 'x', priority: 'normal' });
  return Number(res.headers.get('Location')!.split('/').pop());
}
const outbox = (w: TestWorkspace) =>
  env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND to_addr = 'later@example.com' AND body_text LIKE 'Good morning%'").bind(w.workspaceId).first<{ n: number }>();

describe('send later', () => {
  it('holds a reply until it is due, then sends it as the agent and applies the status', async () => {
    const w = await makeWorkspace();
    const n = await ticket(w);
    const res = await w.browser.post(`/tickets/${n}/messages`, { body: 'Good morning! Fixed.', kind: 'reply', later: '1d', then: 'solved' });
    expect(res.headers.get('Location')).toBe(`/tickets/${n}?scheduled=1`);
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).toContain('Reply scheduled');
    expect((await outbox(w))!.n).toBe(0);

    await runCron(deps, Date.now());
    expect((await outbox(w))!.n).toBe(0);
    await runCron(deps, Date.now() + 2 * 86400_000);
    expect((await outbox(w))!.n).toBe(1);
    const t = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ status: string }>();
    expect(t!.status).toBe('solved');
    const msg = await env.DB.prepare("SELECT author_name FROM messages WHERE workspace_id = ?1 AND body_text LIKE 'Good morning%'").bind(w.workspaceId).first<{ author_name: string }>();
    expect(msg!.author_name).toBe(`Owner ${w.slug}`);
  });

  it('can be sent now or cancelled, and refuses attachments', async () => {
    const w = await makeWorkspace();
    const n = await ticket(w);
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Good morning one', kind: 'reply', later: '1w' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Good morning two', kind: 'reply', later: '1w' });
    const rows = await env.DB.prepare('SELECT id, body FROM scheduled_messages WHERE workspace_id = ?1 ORDER BY body').bind(w.workspaceId).all<{ id: string; body: string }>();
    await w.browser.post(`/tickets/${n}/scheduled/${rows.results[0]!.id}`, { action: 'now' });
    await w.browser.post(`/tickets/${n}/scheduled/${rows.results[1]!.id}`, { action: 'cancel' });
    expect((await outbox(w))!.n).toBe(1);
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM scheduled_messages WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(left!.n).toBe(0);

    const fd = new FormData();
    fd.set('_csrf', w.browser.csrf);
    fd.set('body', 'with file');
    fd.set('kind', 'reply');
    fd.set('later', '4h');
    fd.set('files', new File(['x'], 'a.txt', { type: 'text/plain' }));
    expect((await w.browser.fetch(`/tickets/${n}/messages`, { method: 'POST', body: fd })).status).toBe(400);
  });

  it('keeps scheduled messages per workspace', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const n = await ticket(a);
    await a.browser.post(`/tickets/${n}/messages`, { body: 'Good morning secret', kind: 'reply', later: '1w' });
    const id = (await env.DB.prepare('SELECT id FROM scheduled_messages WHERE workspace_id = ?1').bind(a.workspaceId).first<{ id: string }>())!.id;
    const bn = await ticket(b);
    expect((await b.browser.post(`/tickets/${bn}/scheduled/${id}`, { action: 'now' })).status).toBe(404);
    expect((await b.browser.post(`/tickets/${bn}/scheduled/${id}`, { action: 'cancel' })).status).toBe(404);
  });
});
