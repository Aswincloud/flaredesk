import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, inviteAgent, makeWorkspace, type TestWorkspace } from './helpers';

async function groupId(w: TestWorkspace, name: string): Promise<string> {
  return (await env.DB.prepare('SELECT id FROM groups WHERE workspace_id = ?1 AND name = ?2').bind(w.workspaceId, name).first<{ id: string }>())!.id;
}

async function userId(w: TestWorkspace, email: string): Promise<string> {
  return (await env.DB.prepare('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2').bind(w.workspaceId, email).first<{ id: string }>())!.id;
}

async function saveGroup(w: TestWorkspace, id: string, name: string, members: string[], roundRobin: boolean) {
  const fd = new FormData();
  fd.set('_csrf', w.browser.csrf);
  fd.set('name', name);
  if (roundRobin) fd.set('round_robin', '1');
  for (const m of members) fd.append('members', m);
  const res = await w.browser.fetch(`/settings/groups/${id}`, { method: 'POST', body: fd });
  expect(res.status).toBe(303);
}

describe('groups and round robin', () => {
  it('rotates new tickets through the group members', async () => {
    const w = await makeWorkspace();
    await inviteAgent(w, 'rr1@example.com');
    await inviteAgent(w, 'rr2@example.com');
    const a1 = await userId(w, 'rr1@example.com');
    const a2 = await userId(w, 'rr2@example.com');
    expect((await w.browser.post('/settings/groups', { name: 'Billing' })).status).toBe(303);
    const g = await groupId(w, 'Billing');
    await saveGroup(w, g, 'Billing', [a1, a2], true);
    expect((await w.browser.post('/settings/groups/default', { group: g })).status).toBe(303);

    // Web form tickets get the default group and rotate.
    const assignees: (string | null)[] = [];
    for (let i = 0; i < 3; i++) {
      const anon = new Browser();
      await anon.get(`/w/${w.slug}/new`);
      const res = await anon.post(`/w/${w.slug}/new`, { name: 'C', email: `c${i}@example.com`, subject: `RR ${i}`, body: 'x' });
      expect(res.status).toBeLessThan(400);
    }
    const rows = await env.DB.prepare("SELECT assignee_id, group_id FROM tickets WHERE workspace_id = ?1 AND subject LIKE 'RR %' ORDER BY number").bind(w.workspaceId).all<{ assignee_id: string; group_id: string }>();
    for (const r of rows.results) {
      expect(r.group_id).toBe(g);
      assignees.push(r.assignee_id);
    }
    expect(new Set(assignees.slice(0, 2))).toEqual(new Set([a1, a2]));
    expect(assignees[2]).toBe(assignees[0]);

    // An explicit assignee wins over round robin.
    const manual = await w.browser.post('/tickets/new', { email: 'm@example.com', subject: 'Manual', body: 'x', priority: 'normal', assignee: w.userId, group: g });
    expect(manual.status).toBe(303);
    const m = await env.DB.prepare("SELECT assignee_id FROM tickets WHERE workspace_id = ?1 AND subject = 'Manual'").bind(w.workspaceId).first<{ assignee_id: string }>();
    expect(m!.assignee_id).toBe(w.userId);

    // Group filter on the list.
    const list = await (await w.browser.get(`/tickets?status=all&group=${g}`)).text();
    expect(list).toContain('RR 0');
    const none = await (await w.browser.get(`/tickets?status=all&group=00000000-0000-0000-0000-000000000000`)).text();
    expect(none).not.toContain('RR 0');
  });

  it('least-busy mode gives new tickets to the member with the fewest open tickets', async () => {
    const w = await makeWorkspace();
    await inviteAgent(w, 'busy@example.com');
    await inviteAgent(w, 'free@example.com');
    const busy = await userId(w, 'busy@example.com');
    const free = await userId(w, 'free@example.com');
    await w.browser.post('/settings/groups', { name: 'Load' });
    const g = await groupId(w, 'Load');
    const fd = new FormData();
    fd.set('_csrf', w.browser.csrf);
    fd.set('name', 'Load');
    fd.set('round_robin', '2');
    fd.append('members', busy);
    fd.append('members', free);
    expect((await w.browser.fetch(`/settings/groups/${g}`, { method: 'POST', body: fd })).status).toBe(303);
    // Give "busy" two open tickets first.
    for (const s of ['B1', 'B2']) await w.browser.post('/tickets/new', { email: 'x@example.com', subject: s, body: 'x', priority: 'normal', assignee: busy, group: '' });
    for (const s of ['L1', 'L2', 'L3']) await w.browser.post('/tickets/new', { email: 'x@example.com', subject: s, body: 'x', priority: 'normal', group: g });
    const rows = await env.DB.prepare("SELECT subject, assignee_id FROM tickets WHERE workspace_id = ?1 AND subject LIKE 'L%' ORDER BY subject").bind(w.workspaceId).all<{ subject: string; assignee_id: string }>();
    // free gets L1 and L2 (0 then 1 open vs busy's 2); at 2–2 the tie goes by id.
    expect(rows.results[0]!.assignee_id).toBe(free);
    expect(rows.results[1]!.assignee_id).toBe(free);
    expect([free, busy].sort()[0]).toBe(rows.results[2]!.assignee_id);
  });

  it('skips agents who are away', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'away@example.com');
    const agentId = await userId(w, 'away@example.com');
    await w.browser.post('/settings/groups', { name: 'Desk' });
    const g = await groupId(w, 'Desk');
    await saveGroup(w, g, 'Desk', [w.userId, agentId], true);
    expect((await agent.post('/account/away', { away: '1' })).status).toBe(303);
    expect(await (await w.browser.get('/settings/team')).text()).toContain('>away</span>');
    const assignees = new Set<string>();
    for (let i = 0; i < 3; i++) {
      await w.browser.post('/tickets/new', { email: `x${i}@example.com`, subject: `Away ${i}`, body: 'x', priority: 'normal', group: g });
    }
    const rows = await env.DB.prepare("SELECT assignee_id FROM tickets WHERE workspace_id = ?1 AND subject LIKE 'Away %'").bind(w.workspaceId).all<{ assignee_id: string }>();
    for (const r of rows.results) assignees.add(r.assignee_id);
    expect([...assignees]).toEqual([w.userId]);
    // Everyone away: tickets stay unassigned rather than failing.
    await w.browser.post('/account/away', { away: '1' });
    await w.browser.post('/tickets/new', { email: 'z@example.com', subject: 'Nobody home', body: 'x', priority: 'normal', group: g });
    const t = await env.DB.prepare("SELECT assignee_id FROM tickets WHERE workspace_id = ?1 AND subject = 'Nobody home'").bind(w.workspaceId).first<{ assignee_id: string | null }>();
    expect(t!.assignee_id).toBeNull();
  });

  it('assigns when an unassigned ticket is moved into the group', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/groups', { name: 'Tier 2' });
    const g = await groupId(w, 'Tier 2');
    await saveGroup(w, g, 'Tier 2', [w.userId], true);
    const t = await w.browser.post('/tickets/new', { email: 'x@example.com', subject: 'Escalate me', body: 'x', priority: 'normal', group: '' });
    const n = t.headers.get('Location')!.split('/').pop();
    const before = await env.DB.prepare('SELECT assignee_id FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ assignee_id: string | null }>();
    expect(before!.assignee_id).toBeNull();
    const fd = new FormData();
    fd.set('group', g);
    const res = await w.browser.fetch(`/tickets/${n}/update`, { method: 'POST', body: fd, headers: { 'HX-Request': 'true', 'X-CSRF-Token': w.browser.csrf } });
    expect(res.status).toBe(200);
    const after = await env.DB.prepare('SELECT assignee_id, group_id FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ assignee_id: string; group_id: string }>();
    expect(after).toEqual({ assignee_id: w.userId, group_id: g });
  });

  it('rejects groups and members from other workspaces', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await b.browser.post('/settings/groups', { name: 'Theirs' });
    const theirs = await groupId(b, 'Theirs');
    await a.browser.post('/settings/groups', { name: 'Mine' });
    const mine = await groupId(a, 'Mine');

    expect((await a.browser.post(`/settings/groups/${theirs}`, { name: 'Hijack' })).status).toBe(404);
    expect((await a.browser.post(`/settings/groups/${theirs}/delete`)).status).toBe(404);
    expect((await a.browser.post('/settings/groups/default', { group: theirs })).status).toBe(400);
    const t = await a.browser.post('/tickets/new', { email: 'x@example.com', subject: 'X', body: 'x', priority: 'normal', group: theirs });
    expect(t.status).toBe(400);

    // B's owner can't be added to A's group.
    await saveGroup(a, mine, 'Mine', [b.userId, a.userId], false);
    const members = await env.DB.prepare('SELECT user_id FROM group_members WHERE group_id = ?1').bind(mine).all<{ user_id: string }>();
    expect(members.results.map((r) => r.user_id)).toEqual([a.userId]);
  });
});
