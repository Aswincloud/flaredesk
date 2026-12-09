import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Deps } from '../src/lib/context';
import { scoped } from '../src/lib/db';
import { sendDigests } from '../src/lib/digest';
import { makeWorkspace } from './helpers';

const deps: Deps = { env, waitUntil: (p) => void p.catch(() => {}), origin: 'https://desk.test' };

describe('daily summary email', () => {
  it('is opt-in from the account page and sent once per local day after 8:00', async () => {
    const w = await makeWorkspace();
    const ws = scoped(env.DB, w.workspaceId);
    await w.browser.post('/tickets/new', { email: 'q@example.com', subject: 'Queue item', body: 'x', priority: 'normal', assignee: w.userId });
    await ws.run('UPDATE tickets SET assignee_id = ?2 WHERE workspace_id = ?1', w.userId);
    const load = async () => (await ws.first<any>('SELECT * FROM workspaces WHERE workspace_id = ?1'))!;
    const morning = Date.parse('2026-12-09T09:00:00Z');

    // Not opted in: nothing goes out.
    expect(await sendDigests(deps, ws, await load(), morning)).toBe(0);

    await w.browser.post('/account/notifications', { email: 'assigned', digest: '1' });
    expect(await ws.first('SELECT digest FROM users WHERE workspace_id = ?1 AND id = ?2', w.userId)).toEqual({ digest: 1 });
    const day2 = Date.parse('2026-12-10T07:30:00Z');
    expect(await sendDigests(deps, ws, await load(), day2)).toBe(0); // before 8:00
    expect(await sendDigests(deps, ws, await load(), day2 + 3600_000)).toBe(1);
    expect(await sendDigests(deps, ws, await load(), day2 + 7200_000)).toBe(0); // once a day
    const mail = (await ws.first<{ subject: string; body_text: string }>("SELECT subject, body_text FROM outbox WHERE workspace_id = ?1 AND subject LIKE '%Daily summary%'"))!;
    expect(mail.subject).toContain('2026-12-10');
    expect(mail.body_text).toContain('Queue item');
    expect(mail.body_text).toContain('https://desk.test/tickets/1');

    // Unticking turns it off.
    await w.browser.post('/account/notifications', { email: 'assigned' });
    expect(await ws.first('SELECT digest FROM users WHERE workspace_id = ?1 AND id = ?2', w.userId)).toEqual({ digest: 0 });
  });
});

describe('desktop notifications', () => {
  it('offers the per-browser toggle on the account page', async () => {
    const w = await makeWorkspace();
    const page = await (await w.browser.get('/account')).text();
    expect(page).toContain('data-desktop-notify="1"');
    expect(page).toContain('id="desktop-notify-state"');
  });
});
