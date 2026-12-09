import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatEscape, wantsChat } from '../src/lib/chat';
import type { Deps } from '../src/lib/context';
import { scoped } from '../src/lib/db';
import { createTicket } from '../src/lib/tickets';
import { makeWorkspace } from './helpers';

afterEach(() => vi.restoreAllMocks());

describe('chat notifications', () => {
  it('validates the webhook in settings and stores chosen events', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/settings/chat', { chat_webhook_url: 'http://hooks.example.com/x', chat_events: 'created' })).status).toBe(400);
    const fd = new FormData();
    fd.set('_csrf', w.browser.csrf);
    fd.set('chat_webhook_url', 'https://hooks.example.com/x');
    for (const e of ['created', 'csat', 'bogus']) fd.append('chat_events', e);
    const ok = await w.browser.fetch('/settings/chat', { method: 'POST', body: fd });
    expect(ok.status).toBe(200);
    const row = await env.DB.prepare('SELECT chat_webhook_url, chat_events FROM workspaces WHERE id = ?1').bind(w.workspaceId).first();
    expect(row).toEqual({ chat_webhook_url: 'https://hooks.example.com/x', chat_events: 'created,csat' });
    const page = await (await w.browser.get('/settings/email')).text();
    expect(page).toContain('Chat notifications');
    expect(page).toContain('https://hooks.example.com/x');
  });

  it('posts new tickets as Slack-compatible text with escaped user content', async () => {
    const w = await makeWorkspace();
    const ws = scoped(env.DB, w.workspaceId);
    await ws.run("UPDATE workspaces SET chat_webhook_url = 'https://hooks.example.com/c', chat_events = 'created' WHERE workspace_id = ?1");
    const workspace = (await ws.first<any>('SELECT * FROM workspaces WHERE workspace_id = ?1'))!;
    const bodies: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      if (req.url.startsWith('https://hooks.example.com/c')) bodies.push(await req.text());
      return new Response('ok');
    });
    const pending: Promise<unknown>[] = [];
    const deps: Deps = { env, waitUntil: (p) => void pending.push(p), origin: 'https://desk.test' };
    const { ticket } = await createTicket(deps, ws, workspace, { subject: 'Broken <b>thing</b> & more', body: 'b', channel: 'api', contact: { email: 'c@example.com' }, actor: { type: 'api' } });
    await Promise.all(pending);
    expect(bodies).toHaveLength(1);
    const text = JSON.parse(bodies[0]!).text as string;
    expect(text).toContain(`<https://desk.test/tickets/${ticket.number}|#${ticket.number} Broken &lt;b&gt;thing&lt;/b&gt; &amp; more>`);
    expect(text).toContain('c@\u200bexample.com');

    // System-made tickets (sample data) stay out of the team chat.
    await createTicket(deps, ws, workspace, { subject: 'Sample', body: 'b', channel: 'web', contact: { email: 's@example.com' }, actor: { type: 'system', name: 'flaredesk' } });
    await Promise.all(pending);
    expect(bodies).toHaveLength(1);
  });

  it('only fires for enabled events', () => {
    expect(wantsChat({ chat_webhook_url: 'https://x.test', chat_events: 'sla' }, 'created')).toBe(false);
    expect(wantsChat({ chat_webhook_url: null, chat_events: 'created' }, 'created')).toBe(false);
    expect(wantsChat({ chat_webhook_url: 'https://x.test', chat_events: 'sla,created' }, 'created')).toBe(true);
    expect(chatEscape('<a>&')).toBe('&lt;a&gt;&amp;');
    expect(chatEscape('@channel [x](https://evil)')).toBe('@\u200bchannel [x]\u200b(https://evil)');
  });
});
