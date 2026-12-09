import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { mentionedMembers } from '../src/lib/notify';
import { Browser, inviteAgent, makeWorkspace } from './helpers';

const members = [
  { id: 'a', name: 'Ada Lovelace', email: 'ada@example.com', role: 'agent' as const },
  { id: 'b', name: 'Bob Stone', email: 'bstone@example.com', role: 'agent' as const },
  { id: 'c', name: 'Ada Byron', email: 'byron@example.com', role: 'agent' as const },
];

describe('mentions', () => {
  it('finds members by first name, full name or email handle', () => {
    expect(mentionedMembers('cc @bob please', members).map((m) => m.id)).toEqual(['b']);
    expect(mentionedMembers('@ada.lovelace and @bstone.', members).map((m) => m.id)).toEqual(['a', 'b']);
    expect(mentionedMembers('@ada', members).map((m) => m.id)).toEqual(['a', 'c']);
    expect(mentionedMembers('mail bob@example.com', members)).toEqual([]);
    expect(mentionedMembers('no mentions', members)).toEqual([]);
  });
});

describe('overview', () => {
  it('shows my queue, counts, followed tickets and notifications', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'q@example.com', subject: 'Mine to do', body: 'x', priority: 'high', assignee: w.userId });
    await w.browser.post('/tickets/new', { email: 'q@example.com', subject: 'Nobody has it', body: 'x', priority: 'normal' });
    const html = await (await w.browser.get('/overview')).text();
    expect(html).toContain(`Hi Owner`);
    expect(html).toContain('Mine to do');
    expect(html).not.toContain('>#2 Nobody has it<'); // not in my queue
    expect(html).toMatch(/My open tickets<\/div><div class="stat-value">1</);
    expect(html).toMatch(/Unassigned<\/div><div class="stat-value">1</);
    expect((await new Browser().get('/overview')).status).toBe(303);
  });
});

describe('email preferences', () => {
  it('skips emails an agent switched off but keeps the in-app notification', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'quiet@example.com');
    const agentId = (await env.DB.prepare("SELECT id FROM users WHERE workspace_id = ?1 AND email = 'quiet@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    // Only mentions by email.
    expect((await agent.post('/account/notifications', { email: 'mention' })).status).toBe(303);
    expect(await (await agent.get('/account')).text()).toMatch(/value="mention" checked/);
    const t = await w.browser.post('/tickets/new', { email: 'c@example.com', subject: 'Quiet', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    await w.browser.post(`/tickets/${n}/update`, { assignee: agentId });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'ping @agent', kind: 'note' });
    const mails = await env.DB.prepare("SELECT subject FROM outbox WHERE workspace_id = ?1 AND to_addr = 'quiet@example.com'").bind(w.workspaceId).all<{ subject: string }>();
    expect(mails.results.map((m) => m.subject.split(' ')[0])).toEqual(['Owner']); // the mention only
    const inApp = await env.DB.prepare('SELECT kind FROM notifications WHERE workspace_id = ?1 AND user_id = ?2 ORDER BY created_at').bind(w.workspaceId, agentId).all<{ kind: string }>();
    expect(inApp.results.map((r) => r.kind)).toEqual(['assigned', 'mention']);
  });
});

describe('followers', () => {
  it('notifies followers of new messages, auto-follows writers, and can unfollow', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'follower@example.com');
    const t = await w.browser.post('/tickets/new', { email: 'c@example.com', subject: 'Follow me', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    expect(await (await agent.get(`/tickets/${n}`)).text()).toContain('☆ Follow');
    await agent.post(`/tickets/${n}/follow`, { follow: '1' });
    expect(await (await agent.get(`/tickets/${n}`)).text()).toContain('★ Following');

    await w.browser.post(`/tickets/${n}/messages`, { body: 'Owner note here', kind: 'note' });
    const list = await (await agent.get('/notifications')).text();
    expect(list).toContain('added a note on #');
    expect(list).toContain('Owner note here');

    // The owner auto-followed by writing; the agent's reply notifies them.
    await agent.post(`/tickets/${n}/messages`, { body: 'Agent reply', kind: 'reply' });
    expect(await (await w.browser.get('/notifications')).text()).toContain('replied on #');

    await agent.post(`/tickets/${n}/follow`, { follow: '0' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Second note', kind: 'note' });
    expect(await (await agent.get('/notifications')).text()).not.toContain('Second note');
  });
});

describe('notifications', () => {
  it('notifies on assignment and mentions, shows a count and marks read', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'notif@example.com');
    const agentId = (await env.DB.prepare("SELECT id FROM users WHERE workspace_id = ?1 AND email = 'notif@example.com'").bind(w.workspaceId).first<{ id: string }>())!.id;
    const t = await w.browser.post('/tickets/new', { email: 'c@example.com', subject: 'Needs eyes', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    await w.browser.post(`/tickets/${n}/update`, { assignee: agentId });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Hey @agent, can you check? (also @nobody)', kind: 'note' });
    // A public reply never notifies via mention.
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Thanks @agent', kind: 'reply' });

    const page = await (await agent.get('/tickets')).text();
    expect(page).toContain('class="bell-count">2<');
    const list = await (await agent.get('/notifications')).text();
    expect(list).toContain('Assigned to you: #');
    expect(list).toContain('mentioned you on #');
    const id = /href="\/notifications\/([0-9a-f-]{36})"/.exec(list)![1];
    const open = await agent.get(`/notifications/${id}`);
    expect(open.headers.get('Location')).toBe(`/tickets/${n}`);
    expect(await (await agent.get('/tickets')).text()).toContain('class="bell-count">1<');
    await agent.post('/notifications/read-all');
    expect(await (await agent.get('/tickets')).text()).not.toContain('bell-count');

    // The owner can't open the agent's notifications.
    expect((await w.browser.get(`/notifications/${id}`)).status).toBe(404);
  });
});
