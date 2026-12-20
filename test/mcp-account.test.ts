import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { MAX_MCP_KEYS } from '../src/lib/apikeys';
import { BASE, Browser, inviteAgent, makeWorkspace, uniq } from './helpers';
import { mcpRpc, mcpSetup } from './mcp-helpers';

const KEY_RE = /fdk_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}/;

async function enableMcp(workspaceId: string, on = 1) {
  await env.DB.prepare('UPDATE workspaces SET mcp_enabled = ?2 WHERE id = ?1').bind(workspaceId, on).run();
}

async function mcpKeys(workspaceId: string, userId: string) {
  const r = await env.DB.prepare("SELECT id, name, scope, kind, expires_at, revoked_at FROM api_keys WHERE workspace_id = ?1 AND user_id = ?2 AND kind = 'mcp' ORDER BY created_at")
    .bind(workspaceId, userId)
    .all<{ id: string; name: string; scope: string; kind: string; expires_at: number; revoked_at: number | null }>();
  return r.results;
}

describe('account MCP keys', () => {
  it('hides the form and refuses POST when MCP is disabled', async () => {
    const w = await makeWorkspace();
    const page = await (await w.browser.get('/account')).text();
    expect(page).toContain('Ask an admin to enable MCP in Settings -&gt; MCP.');
    expect(page).not.toContain('action="/account/mcp-keys"');
    expect((await w.browser.post('/account/mcp-keys', { name: 'x' })).status).toBe(403);
    expect(await mcpKeys(w.workspaceId, w.userId)).toHaveLength(0);
  });

  it('still lists and revokes own keys when MCP is disabled afterwards', async () => {
    const { w, key, userId } = await mcpSetup('owner');
    const [row] = await mcpKeys(w.workspaceId, userId);
    await enableMcp(w.workspaceId, 0);
    const page = await (await w.browser.get('/account')).text();
    expect(page).toContain('Ask an admin to enable MCP in Settings -&gt; MCP.');
    expect(page).toContain(`/account/mcp-keys/${row!.id}/revoke`);
    expect(page).not.toContain('action="/account/mcp-keys"');
    expect((await w.browser.post('/account/mcp-keys', { name: 'x' })).status).toBe(403);
    const res = await w.browser.post(`/account/mcp-keys/${row!.id}/revoke`);
    expect(res.status).toBe(303);
    expect((await mcpKeys(w.workspaceId, userId))[0]!.revoked_at).not.toBeNull();
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND action = 'mcp_key.revoke'").bind(w.workspaceId).first<{ n: number }>();
    expect(audit?.n).toBe(1);
    expect(key).toBeTruthy();
  });

  it('creates a read key by default, 90 days, shows it once with the claude mcp add command', async () => {
    const w = await makeWorkspace();
    await enableMcp(w.workspaceId);
    expect(await (await w.browser.get('/account')).text()).toContain('action="/account/mcp-keys"');
    const before = Date.now();
    const res = await w.browser.post('/account/mcp-keys', { name: 'Laptop' });
    expect(res.status).toBe(200);
    const html = await res.text();
    const key = KEY_RE.exec(html)![0];
    expect(html).toContain(`claude mcp add --transport http flaredesk https://desk.test/api/mcp --header &quot;Authorization: Bearer ${key}&quot;`);
    const [row] = await mcpKeys(w.workspaceId, w.userId);
    expect(row).toMatchObject({ name: 'Laptop', scope: 'read', kind: 'mcp' });
    expect(row!.expires_at).toBeGreaterThan(before + 89 * 86_400_000);
    expect(row!.expires_at).toBeLessThan(Date.now() + 91 * 86_400_000);
    // Never shown again.
    expect(KEY_RE.test(await (await w.browser.get('/account')).text())).toBe(false);
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE workspace_id = ?1 AND action = 'mcp_key.create'").bind(w.workspaceId).first<{ detail: string }>();
    expect(audit?.detail).toBe('Laptop');
  });

  it('command uses PUBLIC_URL when set', async () => {
    const w = await makeWorkspace();
    await enableMcp(w.workspaceId);
    const mutable = env as unknown as { PUBLIC_URL: string };
    const original = mutable.PUBLIC_URL;
    mutable.PUBLIC_URL = 'https://public.example';
    try {
      const html = await (await w.browser.post('/account/mcp-keys', { name: 'Laptop' })).text();
      expect(html).toContain('https://public.example/api/mcp');
      expect(html).not.toContain('desk.test/api/mcp');
    } finally {
      mutable.PUBLIC_URL = original;
    }
  });

  it('sends a notice email to the member (Outbox)', async () => {
    const w = await makeWorkspace();
    await enableMcp(w.workspaceId);
    const html = await (await w.browser.post('/account/mcp-keys', { name: 'Laptop', scope: 'read_write', days: '30' })).text();
    const key = KEY_RE.exec(html)![0];
    const mail = await env.DB.prepare('SELECT subject, body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2').bind(w.workspaceId, w.email).first<{ subject: string; body_text: string }>();
    expect(mail?.subject).toBe('New MCP key on your flaredesk account');
    expect(mail?.body_text).toContain('Laptop');
    expect(mail?.body_text).toContain('Scope: Read and write');
    expect(mail?.body_text).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(mail?.body_text).toContain('revoke');
    expect(mail?.body_text).not.toContain(key);
  });

  it('refuses the 11th active key; bad name/scope/days -> 400', async () => {
    const w = await makeWorkspace();
    await enableMcp(w.workspaceId);
    for (const fields of <Record<string, string>[]>[{ name: '' }, { name: '   ' }, { name: 'x'.repeat(101) }, { name: 'a', scope: 'admin' }, { name: 'a', days: '7' }, { name: 'a', days: 'abc' }]) {
      expect((await w.browser.post('/account/mcp-keys', fields)).status).toBe(400);
    }
    expect(await mcpKeys(w.workspaceId, w.userId)).toHaveLength(0);
    for (let i = 0; i < MAX_MCP_KEYS; i++) expect((await w.browser.post('/account/mcp-keys', { name: `k${i}` })).status).toBe(200);
    const res = await w.browser.post('/account/mcp-keys', { name: 'one too many' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('You already have 10 active MCP keys. Revoke one first.');
    // Revoking one frees a slot.
    const [first] = await mcpKeys(w.workspaceId, w.userId);
    expect((await w.browser.post(`/account/mcp-keys/${first!.id}/revoke`)).status).toBeLessThan(400);
    expect((await w.browser.post('/account/mcp-keys', { name: 'fits now' })).status).toBe(200);
  });

  it("member cannot revoke another member's key", async () => {
    const { w, key, userId } = await mcpSetup('owner');
    const other = `${uniq('other')}@example.com`;
    const otherBrowser: Browser = await inviteAgent(w, other, 'agent');
    const [row] = await mcpKeys(w.workspaceId, userId);
    await otherBrowser.post(`/account/mcp-keys/${row!.id}/revoke`);
    expect((await mcpKeys(w.workspaceId, userId))[0]!.revoked_at).toBeNull();
    expect((await mcpRpc(key, 'ping')).status).toBe(200);
    // The owner can revoke their own, and it stops working.
    await w.browser.post(`/account/mcp-keys/${row!.id}/revoke`);
    expect((await mcpKeys(w.workspaceId, userId))[0]!.revoked_at).not.toBeNull();
    expect((await mcpRpc(key, 'ping')).status).toBe(401);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?1 AND action = 'mcp_key.revoke'").bind(w.workspaceId).first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it('created key works on /api/mcp and is refused by /api/v1', async () => {
    const w = await makeWorkspace();
    await enableMcp(w.workspaceId);
    const key = KEY_RE.exec(await (await w.browser.post('/account/mcp-keys', { name: 'Laptop' })).text())![0];
    expect((await mcpRpc(key, 'ping')).status).toBe(200);
    const v1 = await exports.default.fetch(new Request(`${BASE}/api/v1/tickets`, { headers: { Authorization: `Bearer ${key}` } }));
    expect(v1.status).toBe(401);
  });

  it('collaborators get the role note and can create keys', async () => {
    const w = await makeWorkspace();
    await enableMcp(w.workspaceId);
    const collab = await inviteAgent(w, `${uniq('collab')}@example.com`, 'collaborator');
    expect(await (await collab.get('/account')).text()).toContain('Your role limits MCP to reading tickets and adding internal notes.');
    expect((await collab.post('/account/mcp-keys', { name: 'c' })).status).toBe(200);
  });
});
