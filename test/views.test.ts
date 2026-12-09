import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { canonicalViewQuery } from '../src/lib/views';
import { inviteAgent, makeWorkspace, type TestWorkspace } from './helpers';

async function newTicket(w: TestWorkspace, subject: string, extra: Record<string, string> = {}): Promise<number> {
  const res = await w.browser.post('/tickets/new', { email: 'c@example.com', subject, body: 'body', priority: 'normal', ...extra });
  expect(res.status).toBe(303);
  return Number(res.headers.get('Location')!.split('/').pop());
}

describe('saved views', () => {
  it('normalises view queries to valid filters only', () => {
    expect(canonicalViewQuery('?status=open&tag=Billing&evil=1&page=3')).toBe('status=open&tag=billing');
    expect(canonicalViewQuery('status=bogus')).toBe('');
  });

  it('saves, lists and deletes a personal view', async () => {
    const w = await makeWorkspace();
    await newTicket(w, 'Billing thing', { tags: 'billing' });
    const save = await w.browser.post('/tickets/views', { name: 'My billing', query: 'tag=billing&status=all' });
    expect(save.status).toBe(303);
    expect(save.headers.get('Location')).toContain('view=saved');

    const html = await (await w.browser.get('/tickets?status=all&tag=billing')).text();
    // Personal views are marked with a star icon, shared ones with a bookmark.
    expect(html).toMatch(/title="Your view">\s*<svg[^>]*>.*?<\/svg>\s*My billing/s);
    expect(html).toContain('Delete view');

    const id = (await env.DB.prepare('SELECT id FROM saved_views WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>())!.id;
    const del = await w.browser.post(`/tickets/views/${id}/delete`);
    expect(del.headers.get('Location')).toBe('/tickets?view=deleted');
    expect(await (await w.browser.get('/tickets')).text()).not.toContain('My billing');
  });

  it('keeps personal views private, shares admin views, and isolates workspaces', async () => {
    const owner = await makeWorkspace();
    const agent = await inviteAgent(owner, 'agent1@example.com');
    await owner.browser.post('/tickets/views', { name: 'Owner private', query: 'priority=high' });
    await owner.browser.post('/tickets/views', { name: 'Team urgent', query: 'priority=urgent', shared: '1' });
    // An agent's attempt to share is downgraded to personal.
    await agent.post('/tickets/views', { name: 'Agent view', query: 'priority=low', shared: '1' });

    const agentList = await (await agent.get('/tickets')).text();
    expect(agentList).toContain('Team urgent');
    expect(agentList).toContain('Agent view');
    expect(agentList).not.toContain('Owner private');
    const ownerList = await (await owner.browser.get('/tickets')).text();
    expect(ownerList).not.toContain('Agent view');

    // Agents cannot delete the shared view.
    const shared = (await env.DB.prepare("SELECT id FROM saved_views WHERE workspace_id = ?1 AND name = 'Team urgent'").bind(owner.workspaceId).first<{ id: string }>())!.id;
    expect((await agent.post(`/tickets/views/${shared}/delete`)).status).toBe(404);

    const other = await makeWorkspace();
    expect(await (await other.browser.get('/tickets')).text()).not.toContain('Team urgent');
    expect((await other.browser.post(`/tickets/views/${shared}/delete`)).status).toBe(404);
  });
});

describe('bulk actions', () => {
  it('updates status, assignee and tags on the selected tickets only', async () => {
    const w = await makeWorkspace();
    const a = await newTicket(w, 'Bulk A');
    const b = await newTicket(w, 'Bulk B');
    const c = await newTicket(w, 'Bulk C');
    const fd = new FormData();
    fd.set('_csrf', w.browser.csrf);
    fd.append('n', String(a));
    fd.append('n', String(b));
    fd.set('status', 'pending');
    fd.set('assignee', 'me');
    fd.set('add_tag', 'Follow Up');
    fd.set('back', 'status=all');
    const res = await w.browser.fetch('/tickets/bulk', { method: 'POST', body: fd });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/tickets?status=all&bulk=2');

    const rows = await env.DB.prepare('SELECT number, status, assignee_id FROM tickets WHERE workspace_id = ?1 ORDER BY number').bind(w.workspaceId).all<{ number: number; status: string; assignee_id: string | null }>();
    const by = Object.fromEntries(rows.results.map((r) => [r.number, r]));
    expect(by[a]!.status).toBe('pending');
    expect(by[b]!.assignee_id).toBe(w.userId);
    expect(by[c]!.status).toBe('new');
    const tags = await env.DB.prepare("SELECT COUNT(*) AS n FROM ticket_tags WHERE workspace_id = ?1 AND tag = 'follow-up'").bind(w.workspaceId).first<{ n: number }>();
    expect(tags!.n).toBe(2);

    const page = await (await w.browser.get('/tickets?status=all&bulk=2')).text();
    expect(page).toContain('Updated 2 tickets.');
  });

  it('cannot touch tickets in another workspace', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const n = await newTicket(b, 'Victim ticket');
    const fd = new FormData();
    fd.set('_csrf', a.browser.csrf);
    fd.append('n', String(n));
    fd.set('status', 'closed');
    const res = await a.browser.fetch('/tickets/bulk', { method: 'POST', body: fd });
    expect(res.headers.get('Location')).toContain('bulk=0');
    const t = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(b.workspaceId, n).first<{ status: string }>();
    expect(t!.status).toBe('new');
  });
});
