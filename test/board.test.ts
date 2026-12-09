import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { makeWorkspace } from './helpers';

describe('ticket board', () => {
  it('shows tickets in status columns and moves them', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Card one', body: 'x', priority: 'urgent' });
    await w.browser.post('/tickets/new', { email: 'b@example.com', subject: 'Card two', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/2/update', { status: 'pending' });
    await w.browser.post('/tickets/new', { email: 'c@example.com', subject: 'Old solved', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/3/update', { status: 'solved' });
    await env.DB.prepare('UPDATE tickets SET solved_at = 0, updated_at = 0 WHERE workspace_id = ?1 AND number = 3').bind(w.workspaceId).run();

    const res = await w.browser.get('/tickets/board');
    expect(res.status).toBe(200);
    const html = await res.text();
    const col = (s: string) => html.slice(html.indexOf(`data-status="${s}"`), html.indexOf('</section>', html.indexOf(`data-status="${s}"`)));
    expect(col('new') + col('open')).toContain('Card one');
    expect(col('new') + col('open')).toContain('badge prio-urgent');
    expect(col('pending')).toContain('Card two');
    // Solved shows only the last week.
    expect(html).not.toContain('Old solved');

    // The no-JS move form returns to the board.
    const moved = await w.browser.post('/tickets/1/update', { status: 'on_hold', back: 'board' });
    expect(moved.status).toBe(303);
    expect(moved.headers.get('Location')).toBe('/tickets/board');
    const after = await (await w.browser.get('/tickets/board?assignee=none')).text();
    const hold = after.slice(after.indexOf('data-status="on_hold"'), after.indexOf('</section>', after.indexOf('data-status="on_hold"')));
    expect(hold).toContain('Card one');

    // The list links to the board with the same filters.
    expect(await (await w.browser.get('/tickets?assignee=me')).text()).toContain('/tickets/board?assignee=me');
  });
});
