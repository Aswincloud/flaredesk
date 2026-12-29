import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { inviteAgent, makeWorkspace } from './helpers';

const userId = async (workspaceId: string, email: string) =>
  (await env.DB.prepare('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2').bind(workspaceId, email).first<{ id: string }>())!.id;

describe('collaborators', () => {
  it('read tickets and add internal notes, nothing else', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'cust@example.com', subject: 'Crash on save', body: 'It crashes', priority: 'normal' });
    const collab = await inviteAgent(w, 'eng@example.com', 'collaborator');

    const list = await collab.get('/tickets');
    expect(list.status).toBe(200);
    expect(await list.text()).not.toContain('id="bulk"');
    expect(await (await w.browser.get('/tickets')).text()).toContain('id="bulk"');
    const page = await (await collab.get('/tickets/1')).text();
    expect(page).toContain('Add note');
    expect(page).toContain('collab-readonly');
    expect(page).not.toContain('Send &amp; solve');
    expect(page).not.toContain('href="/reports"');
    expect(page).not.toContain('href="/settings"');

    // A note works and stays internal.
    expect((await collab.post('/tickets/1/messages', { kind: 'note', body: 'Looks like the 2.3 regression' })).status).toBe(303);
    const note = await env.DB.prepare("SELECT public FROM messages WHERE workspace_id = ?1 AND body_text LIKE 'Looks like%'").bind(w.workspaceId).first<{ public: number }>();
    expect(note).toEqual({ public: 0 });

    // Replies, status changes and everything outside the allowlist are refused.
    expect((await collab.post('/tickets/1/messages', { kind: 'reply', body: 'Hi customer' })).status).toBe(403);
    expect((await collab.post('/tickets/1/messages', { kind: 'note', body: 'x', status: 'solved' })).status).toBe(403);
    expect((await collab.post('/tickets/1/messages', { kind: 'note', body: 'x', macro_assign: '1' })).status).toBe(403);
    expect((await collab.post('/tickets/1/update', { status: 'solved' })).status).toBe(403);
    // Percent-encoded paths are routed decoded, so they must be judged decoded too.
    expect((await collab.post('/%74ickets/1/update', { status: 'solved' })).status).toBeGreaterThanOrEqual(400);
    expect((await collab.post('/tickets/1/%75pdate', { status: 'solved' })).status).toBeGreaterThanOrEqual(400);
    expect((await collab.get('/%73ettings')).status).toBeGreaterThanOrEqual(400);
    expect((await collab.post('/tickets/bulk', { ids: '1', status: 'solved' })).status).toBe(403);
    expect((await collab.post('/tickets/1/spam', {})).status).toBe(403);
    for (const path of ['/tickets/new', '/settings', '/settings/team', '/reports', '/reports/tickets.csv', '/contacts', '/kb']) {
      expect((await collab.get(path)).status, path).toBe(403);
    }
    const t = await env.DB.prepare('SELECT status FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ status: string }>();
    expect(t!.status).toBe('new');
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text = 'Hi customer'").bind(w.workspaceId).first<{ n: number }>())!.n).toBe(0);

    // Own account and the public help center still work.
    expect((await collab.get('/account')).status).toBe(200);
    expect((await collab.get(`/w/${w.slug}/kb`)).status).toBe(200);
  });

  it('can be mentioned but never assigned', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'cust@example.com', subject: 'Bug', body: 'x', priority: 'normal' });
    await inviteAgent(w, 'eng2@example.com', 'collaborator');
    const id = await userId(w.workspaceId, 'eng2@example.com');

    const page = await (await w.browser.get('/tickets/1')).text();
    expect(page).not.toContain(`<option value="${id}"`);
    // Listed for @mentions (the invite names them "Agent eng2@example.com"; a handle holds no "@").
    expect(page).toContain('&quot;h&quot;:&quot;agent.eng2example.com&quot;');

    expect((await w.browser.post('/tickets/1/update', { assignee: id })).status).toBe(400);
    const t = await env.DB.prepare('SELECT assignee_id FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ assignee_id: string | null }>();
    expect(t!.assignee_id).toBeNull();

    await w.browser.post('/tickets/1/messages', { kind: 'note', body: 'Can you look? @eng2' });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = ?1 AND user_id = ?2 AND kind = 'mention'").bind(w.workspaceId, id).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('demoting an agent to collaborator hands back their tickets', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'cust@example.com', subject: 'Mine', body: 'x', priority: 'normal' });
    const agent = await inviteAgent(w, 'was-agent@example.com');
    const id = await userId(w.workspaceId, 'was-agent@example.com');
    expect((await w.browser.post('/tickets/1/update', { assignee: id })).status).toBeLessThan(400);
    expect((await w.browser.post(`/settings/team/${id}/role`, { role: 'collaborator' })).status).toBe(303);
    const t = await env.DB.prepare('SELECT assignee_id FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ assignee_id: string | null }>();
    expect(t!.assignee_id).toBeNull();
    // The new role applies to their existing session straight away.
    expect((await agent.post('/tickets/1/update', { status: 'solved' })).status).toBe(403);
  });
});
