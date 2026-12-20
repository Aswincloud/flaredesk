import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApiKey } from '../src/lib/apikeys';
import { scoped } from '../src/lib/db';
import { inviteAgent, makeWorkspace } from './helpers';
import { mcpRpc, mcpSetup } from './mcp-helpers';

async function auditCount(workspaceId: string, action: string) {
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND action = ?2').bind(workspaceId, action).first<{ n: number }>();
  return r?.n ?? 0;
}

async function mcpEnabled(workspaceId: string) {
  const r = await env.DB.prepare('SELECT mcp_enabled AS n FROM workspaces WHERE id = ?1').bind(workspaceId).first<{ n: number }>();
  return r?.n;
}

describe('settings MCP', () => {
  it('admin enables and disables MCP with audit rows', async () => {
    const w = await makeWorkspace();
    expect(await mcpEnabled(w.workspaceId)).toBe(0);
    const on = await w.browser.post('/settings/mcp', { enabled: '1' });
    expect(on.status).toBe(303);
    expect(await mcpEnabled(w.workspaceId)).toBe(1);
    expect(await auditCount(w.workspaceId, 'mcp.enable')).toBe(1);
    await w.browser.post('/settings/mcp', { enabled: '0' });
    expect(await mcpEnabled(w.workspaceId)).toBe(0);
    expect(await auditCount(w.workspaceId, 'mcp.disable')).toBe(1);
  });

  it('agent and collaborator get 403', async () => {
    const w = await makeWorkspace();
    for (const role of ['agent', 'collaborator'] as const) {
      const b = await inviteAgent(w, `${role}@example.com`, role);
      expect((await b.get('/settings/mcp')).status).toBe(403);
      expect((await b.post('/settings/mcp', { enabled: '1' })).status).toBe(403);
    }
    expect(await mcpEnabled(w.workspaceId)).toBe(0);
  });

  it("lists every member's MCP keys and admin can revoke one", async () => {
    const { w, key, userId } = await mcpSetup('agent');
    const own = await createApiKey(scoped(env.DB, w.workspaceId), 'Owner laptop', w.userId, { scope: 'read', kind: 'mcp', userId: w.userId, expiresAt: Date.now() + 86_400_000 });
    const html = await (await w.browser.get('/settings/mcp')).text();
    expect(html).toContain('mcp test');
    expect(html).toContain('Owner laptop');
    expect(html).not.toContain(key);
    expect(html).not.toContain(own.key);
    const row = await env.DB.prepare("SELECT id FROM api_keys WHERE workspace_id = ?1 AND user_id = ?2 AND kind = 'mcp'").bind(w.workspaceId, userId).first<{ id: string }>();
    expect(html).toContain(`/settings/mcp/keys/${row!.id}/revoke`);
    expect((await mcpRpc(key, 'ping')).status).toBe(200);
    expect((await w.browser.post(`/settings/mcp/keys/${row!.id}/revoke`)).status).toBe(303);
    expect((await mcpRpc(key, 'ping')).status).toBe(401);
    expect(await auditCount(w.workspaceId, 'mcp_key.revoke')).toBe(1);
  });

  it('revoke is scoped to the workspace and to mcp keys', async () => {
    const a = await mcpSetup('owner');
    const b = await mcpSetup('owner');
    const other = await env.DB.prepare("SELECT id FROM api_keys WHERE workspace_id = ?1 AND kind = 'mcp'").bind(b.w.workspaceId).first<{ id: string }>();
    const rest = await createApiKey(scoped(env.DB, a.w.workspaceId), 'rest', a.w.userId, { scope: 'read' });
    const restRow = await env.DB.prepare("SELECT id FROM api_keys WHERE workspace_id = ?1 AND kind = 'workspace'").bind(a.w.workspaceId).first<{ id: string }>();
    await a.w.browser.post(`/settings/mcp/keys/${other!.id}/revoke`);
    await a.w.browser.post(`/settings/mcp/keys/${restRow!.id}/revoke`);
    const rows = await env.DB.prepare('SELECT workspace_id, kind, revoked_at FROM api_keys WHERE id IN (?1, ?2)').bind(other!.id, restRow!.id).all<{ revoked_at: number | null }>();
    expect(rows.results.every((r) => r.revoked_at === null)).toBe(true);
    expect(await auditCount(a.w.workspaceId, 'mcp_key.revoke')).toBe(0);
    expect(rest.key).toBeTruthy();
  });

  it('endpoint shown uses PUBLIC_URL when set', async () => {
    const w = await makeWorkspace();
    const mutable = env as unknown as { PUBLIC_URL: string };
    const original = mutable.PUBLIC_URL;
    mutable.PUBLIC_URL = 'https://public.example';
    try {
      const html = await (await w.browser.get('/settings/mcp')).text();
      expect(html).toContain('https://public.example/api/mcp');
      expect(html).not.toContain('desk.test/api/mcp');
    } finally {
      mutable.PUBLIC_URL = original;
    }
  });

  it('nav shows MCP under Channels', async () => {
    const w = await makeWorkspace();
    const html = await (await w.browser.get('/settings/mcp')).text();
    expect(html).toMatch(/href="\/settings\/api-keys"[^]*href="\/settings\/mcp"/);
  });

  it('an mcp key alone does not mark "Connect other tools" done; an active workspace key does', async () => {
    const { w } = await mcpSetup('owner');
    const done = async () => /Connect other tools<span class="sr-only"> \(done\)/.test(await (await w.browser.get('/settings/start')).text());
    expect(await done()).toBe(false);
    const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'rest', w.userId, { scope: 'read' });
    expect(key).toBeTruthy();
    expect(await done()).toBe(true);
    await env.DB.prepare("UPDATE api_keys SET revoked_at = 1 WHERE workspace_id = ?1 AND kind = 'workspace'").bind(w.workspaceId).run();
    expect(await done()).toBe(false);
  });
});
