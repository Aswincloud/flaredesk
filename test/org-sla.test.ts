import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { inviteAgent, makeWorkspace } from './helpers';

describe('per-organization SLA', () => {
  it('scales targets for the organization and only admins can set it', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/contacts/orgs', { name: 'Acme VIP', domain: 'acme-vip.test' });
    const org = (await env.DB.prepare('SELECT id FROM organizations WHERE workspace_id = ?1').bind(w.workspaceId).first<{ id: string }>())!;
    const policy = (await env.DB.prepare("SELECT first_response_minutes AS fr, resolution_minutes AS res FROM sla_policies WHERE workspace_id = ?1 AND priority = 'normal'")
      .bind(w.workspaceId)
      .first<{ fr: number; res: number }>())!;

    // An agent can edit the organization but not its SLA.
    const agent = await inviteAgent(w, 'sla-agent@example.com');
    await agent.post(`/contacts/orgs/${org.id}`, { name: 'Acme VIP', notes: '', sla_percent: '25' });
    const pct = async () => (await env.DB.prepare('SELECT sla_percent FROM organizations WHERE workspace_id = ?1').bind(w.workspaceId).first<{ sla_percent: number | null }>())!.sla_percent;
    expect(await pct()).toBeNull();
    expect(await (await agent.get(`/contacts/orgs/${org.id}`)).text()).toMatch(/<select name="sla_percent" disabled/);

    // Unknown values fall back to standard; 50 sticks and is audited.
    await w.browser.post(`/contacts/orgs/${org.id}`, { name: 'Acme VIP', notes: '', sla_percent: '7' });
    expect(await pct()).toBeNull();
    await w.browser.post(`/contacts/orgs/${org.id}`, { name: 'Acme VIP', notes: '', sla_percent: '50' });
    expect(await pct()).toBe(50);
    expect(await env.DB.prepare("SELECT detail FROM audit_log WHERE workspace_id = ?1 AND action = 'org.sla'").bind(w.workspaceId).first()).toEqual({ detail: 'Acme VIP: 50%' });

    expect(await (await w.browser.get('/contacts/orgs')).text()).toContain('⚡ 50%');
    await w.browser.post('/tickets/new', { email: 'boss@acme-vip.test', subject: 'VIP', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'joe@elsewhere.test', subject: 'Regular', body: 'x', priority: 'normal' });
    const t = await env.DB.prepare('SELECT subject, first_response_due_at - created_at AS fr, resolution_due_at - created_at AS res FROM tickets WHERE workspace_id = ?1 ORDER BY number')
      .bind(w.workspaceId)
      .all<{ subject: string; fr: number; res: number }>();
    const [vip, regular] = t.results;
    expect(regular!.fr).toBe(policy.fr * 60_000);
    expect(vip!.fr).toBe(Math.round(policy.fr / 2) * 60_000);
    expect(vip!.res).toBe(Math.round(policy.res / 2) * 60_000);

    expect(await (await w.browser.get('/tickets/1')).text()).toContain('50% SLA');
    // A priority change recomputes with the organization's scale too.
    await w.browser.post('/tickets/1/update', { priority: 'high' });
    const high = (await env.DB.prepare("SELECT first_response_minutes AS fr FROM sla_policies WHERE workspace_id = ?1 AND priority = 'high'").bind(w.workspaceId).first<{ fr: number }>())!;
    const after = (await env.DB.prepare('SELECT first_response_due_at - created_at AS fr FROM tickets WHERE workspace_id = ?1 AND number = 1').bind(w.workspaceId).first<{ fr: number }>())!;
    expect(after.fr).toBe(Math.max(1, Math.round(high.fr / 2)) * 60_000);
  });
});
