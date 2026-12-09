import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace, type TestWorkspace } from './helpers';

async function solvedTicket(w: TestWorkspace, email = 'happy@example.com'): Promise<{ n: number; token: string }> {
  const res = await w.browser.post('/tickets/new', { email, subject: 'Need help', body: 'please', priority: 'normal' });
  const n = Number(res.headers.get('Location')!.split('/').pop());
  await w.browser.post(`/tickets/${n}/messages`, { body: 'Fixed it!', kind: 'reply', status: 'solved' });
  const mail = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2 AND subject LIKE 'How did we do?%' ORDER BY created_at DESC")
    .bind(w.workspaceId, email)
    .first<{ body_text: string }>();
  const token = /\/csat\/([A-Za-z0-9_-]+)\?r=good/.exec(mail?.body_text ?? '')?.[1] ?? '';
  return { n, token };
}

describe('CSAT', () => {
  it('emails a survey on solve and records one rating via POST', async () => {
    const w = await makeWorkspace();
    const { n, token } = await solvedTicket(w);
    expect(token).not.toBe('');

    const anon = new Browser();
    // GET (e.g. a mail scanner prefetching the link) does not record anything.
    const page = await anon.get(`/csat/${token}?r=good`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('How did we do?');
    const before = await env.DB.prepare('SELECT rating FROM csat_ratings WHERE workspace_id = ?1').bind(w.workspaceId).first<{ rating: string | null }>();
    expect(before!.rating).toBeNull();

    const post = await anon.post(`/csat/${token}`, { rating: 'good', comment: 'Super <b>fast</b>' });
    expect(post.status).toBe(200);
    expect(await post.text()).toContain('Thank you');
    const again = await anon.post(`/csat/${token}`, { rating: 'bad' });
    expect(await again.text()).toContain('already rated');

    const ticket = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(ticket).toContain('👍 Good');
    expect(ticket).toContain('Super &lt;b&gt;fast&lt;/b&gt;');
  });

  it('does not survey twice, and can be turned off', async () => {
    const w = await makeWorkspace();
    const { n, token } = await solvedTicket(w);
    await new Browser().post(`/csat/${token}`, { rating: 'bad' });
    // Reopen and solve again: already rated, so no second survey.
    await w.browser.post(`/tickets/${n}/update`, { status: 'open' });
    await w.browser.post(`/tickets/${n}/update`, { status: 'solved' });
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'How did we do?%'").bind(w.workspaceId).first<{ n: number }>();
    expect(count!.n).toBe(1);

    await w.browser.post('/settings', { name: 'No CSAT', slug: w.slug, auto_close_days: '4', auto_ack: '1' });
    const second = await solvedTicket(w, 'other@example.com');
    expect(second.token).toBe('');
  });

  it('delays the survey when configured and skips reopened tickets', async () => {
    const { runCron } = await import('../src/lib/cron');
    const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };
    const w = await makeWorkspace();
    await w.browser.post('/settings', { name: 'D', slug: w.slug, auto_close_days: '0', csat_enabled: '1', csat_delay_hours: '24' });
    const surveys = async (to: string) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2 AND subject LIKE 'How did we do?%'").bind(w.workspaceId, to).first<{ n: number }>())!.n;
    const make = async (email: string) => {
      const res = await w.browser.post('/tickets/new', { email, subject: 'Later survey', body: 'x', priority: 'normal' });
      const n = res.headers.get('Location')!.split('/').pop();
      await w.browser.post(`/tickets/${n}/messages`, { body: 'Done', kind: 'reply', status: 'solved' });
      return n;
    };
    await make('wait@example.com');
    const reopened = await make('reopen@example.com');
    expect(await surveys('wait@example.com')).toBe(0);
    await w.browser.post(`/tickets/${reopened}/update`, { status: 'open' });
    await runCron(deps, Date.now() + 25 * 3600_000);
    expect(await surveys('wait@example.com')).toBe(1);
    expect(await surveys('reopen@example.com')).toBe(0);
  });

  it('lets the requester rate from the portal, once', async () => {
    const w = await makeWorkspace();
    const visitor = new Browser();
    await visitor.get(`/w/${w.slug}/new`);
    const html = await (await visitor.post(`/w/${w.slug}/new`, { name: 'P', email: 'portal-rate@example.com', subject: 'Rate in portal', body: 'x' })).text();
    const link = /https:\/\/desk\.test(\/p\/[A-Za-z0-9_-]+)/.exec(html)![1]!;
    const n = (await env.DB.prepare("SELECT number FROM tickets WHERE workspace_id = ?1 AND subject = 'Rate in portal'").bind(w.workspaceId).first<{ number: number }>())!.number;
    expect(await (await visitor.get(`${link}/t/${n}`)).text()).not.toContain('portal-rate');
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Done', kind: 'reply', status: 'solved' });
    expect(await (await visitor.get(`${link}/t/${n}`)).text()).toContain('portal-rate');
    expect((await visitor.post(`${link}/t/${n}/rate`, { rating: 'good' })).status).toBe(200);
    await visitor.post(`${link}/t/${n}/rate`, { rating: 'bad' });
    const r = await env.DB.prepare('SELECT rating FROM csat_ratings WHERE workspace_id = ?1').bind(w.workspaceId).first<{ rating: string }>();
    expect(r!.rating).toBe('good');
    expect(await (await visitor.get(`${link}/t/${n}`)).text()).not.toContain('portal-rate');
  });

  it('alerts the assignee about a bad rating', async () => {
    const w = await makeWorkspace();
    const res = await w.browser.post('/tickets/new', { email: 'sad@example.com', subject: 'Meh', body: 'x', priority: 'normal', assignee: w.userId });
    const n = res.headers.get('Location')!.split('/').pop();
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Done', kind: 'reply', status: 'solved' });
    const mail = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'sad@example.com' AND subject LIKE 'How did we do?%'").bind(w.workspaceId).first<{ body_text: string }>();
    const token = /\/csat\/([A-Za-z0-9_-]+)\?r=good/.exec(mail!.body_text)![1];
    await new Browser().post(`/csat/${token}`, { rating: 'bad', comment: 'Too slow' });
    const notes = await env.DB.prepare("SELECT text FROM notifications WHERE workspace_id = ?1 AND user_id = ?2 AND kind = 'csat'").bind(w.workspaceId, w.userId).all<{ text: string }>();
    expect(notes.results).toHaveLength(1);
    expect(notes.results[0]!.text).toContain('Bad rating on #');
  });

  it('fires a csat.rated webhook', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/webhooks', { url: 'https://hooks.example.com/csat', events: 'csat.rated' })).status).toBe(200);
    const { token } = await solvedTicket(w, 'hook@example.com');
    await new Browser().post(`/csat/${token}`, { rating: 'good', comment: 'nice' });
    const del = await env.DB.prepare("SELECT event FROM webhook_deliveries WHERE workspace_id = ?1 AND event = 'csat.rated'").bind(w.workspaceId).first<{ event: string }>();
    expect(del?.event).toBe('csat.rated');
  });

  it('can send a test ping to a webhook and logs it without retries', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/webhooks', { url: 'https://hooks.example.com/ping', events: 'ticket.created' });
    const id = (await env.DB.prepare('SELECT id FROM webhooks WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>())!.id;
    const res = await w.browser.post(`/settings/webhooks/${id}/test`);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/Test deliver/);
    const d = await env.DB.prepare("SELECT status FROM webhook_deliveries WHERE workspace_id = ?1 AND event = 'ping'").bind(w.workspaceId).first<{ status: string }>();
    expect(['success', 'failed']).toContain(d!.status);
    const other = await makeWorkspace();
    expect((await other.browser.post(`/settings/webhooks/${id}/test`)).status).toBe(404);
  });

  it('rejects unknown tokens', async () => {
    expect((await new Browser().get('/csat/not-a-valid-token-at-all-123')).status).toBe(404);
    expect((await new Browser().post('/csat/not-a-valid-token-at-all-123', { rating: 'good' })).status).toBe(404);
  });
});
