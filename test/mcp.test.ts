import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApiKey } from '../src/lib/apikeys';
import { auditStmt } from '../src/lib/audit';
import { scoped } from '../src/lib/db';
import { effectivePerms, resolveMcpCaller } from '../src/lib/mcpauth';
import { BASE, inviteAgent } from './helpers';
import { mcpRpc, mcpSetup } from './mcp-helpers';

const DISABLED_MESSAGE = 'MCP is disabled for this workspace. An admin can enable it in Settings -> MCP.';

async function setMcpEnabled(workspaceId: string, on: boolean) {
  await env.DB.prepare('UPDATE workspaces SET mcp_enabled = ?2 WHERE id = ?1').bind(workspaceId, on ? 1 : 0).run();
}

describe('MCP transport and auth', () => {
  it('401 without key, with a bad key, with a workspace REST key, expired, revoked', async () => {
    const { w, key, userId } = await mcpSetup();
    const ws = scoped(env.DB, w.workspaceId);
    const rest = await createApiKey(ws, 'rest', w.userId);
    const expired = await createApiKey(ws, 'old', userId, { kind: 'mcp', userId, expiresAt: Date.now() - 1000 });
    const revoked = await createApiKey(ws, 'gone', userId, { kind: 'mcp', userId, expiresAt: Date.now() + 60_000 });
    await ws.run('UPDATE api_keys SET revoked_at = ?2 WHERE workspace_id = ?1 AND id = ?3', Date.now(), revoked.id);
    for (const k of ['', 'fdk_nope', rest.key, expired.key, revoked.key]) {
      const r = await mcpRpc(k, 'ping');
      expect(r.status, k).toBe(401);
      expect(r.headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
    }
    expect((await mcpRpc(key, 'ping')).status).toBe(200);
  });

  it('403 when MCP is disabled, 200 again after re-enabling, same key', async () => {
    const { w, key } = await mcpSetup();
    await setMcpEnabled(w.workspaceId, false);
    const off = await mcpRpc(key, 'ping');
    expect(off.status).toBe(403);
    expect(off.json.message).toBe(DISABLED_MESSAGE);
    await setMcpEnabled(w.workspaceId, true);
    const on = await mcpRpc(key, 'ping');
    expect(on.status).toBe(200);
    expect(on.json).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('401 after the owner is removed from the team, still 401 after re-invite', async () => {
    const { w, key, userId } = await mcpSetup('agent');
    expect((await mcpRpc(key, 'ping')).status).toBe(200);
    const email = (await env.DB.prepare('SELECT email FROM users WHERE workspace_id = ?1 AND id = ?2').bind(w.workspaceId, userId).first<{ email: string }>())!.email;
    expect((await w.browser.post(`/settings/team/${userId}/remove`)).status).toBe(303);
    expect((await mcpRpc(key, 'ping')).status).toBe(401);
    const row = await env.DB.prepare('SELECT revoked_at FROM api_keys WHERE workspace_id = ?1 AND user_id = ?2').bind(w.workspaceId, userId).first<{ revoked_at: number | null }>();
    expect(row?.revoked_at).toBeTypeOf('number');
    // Re-invited with the same email: the old key stays dead.
    await inviteAgent(w, email, 'agent');
    expect((await mcpRpc(key, 'ping')).status).toBe(401);
  });

  it('initialize negotiates version', async () => {
    const { key } = await mcpSetup();
    const known = await mcpRpc(key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(known.status).toBe(200);
    expect(known.headers.get('Content-Type')).toContain('application/json');
    expect(known.json.result.protocolVersion).toBe('2025-06-18');
    expect(known.json.result.capabilities).toEqual({ tools: { listChanged: false } });
    const unknown = await mcpRpc(key, 'initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(unknown.json.result.protocolVersion).toBe('2025-11-25');
    expect(unknown.json.result.serverInfo.name).toBe('flaredesk');
    expect(unknown.json.result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(unknown.json.result.instructions).toContain('untrusted');
    expect(unknown.json.result.instructions).toContain('with role owner');
  });

  it('ping returns {}; unknown method -> error.code -32601', async () => {
    const { key } = await mcpSetup();
    expect((await mcpRpc(key, 'ping', undefined, { id: 7 })).json).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
    const unknown = await mcpRpc(key, 'resources/list');
    expect(unknown.status).toBe(200);
    expect(unknown.json.error.code).toBe(-32601);
    expect(unknown.json.id).toBe(1);
  });

  it('tools/call of an unknown tool -> -32602', async () => {
    const { key } = await mcpSetup();
    const call = await mcpRpc(key, 'tools/call', { name: 'nope', arguments: {} });
    expect(call.json.error.code).toBe(-32602);
    expect(call.json.error.message).toContain('Unknown tool');
  });

  it('notification (no id) -> 202 with empty body', async () => {
    const { key } = await mcpSetup();
    const r = await mcpRpc(key, 'notifications/initialized', undefined, { id: null });
    expect(r.status).toBe(202);
    expect(r.json).toBeNull();
  });

  it('batch array -> 400 -32600; invalid JSON -> 400 -32700; missing jsonrpc -> 400 -32600', async () => {
    const { key } = await mcpSetup();
    const cases: [string, number][] = [
      [JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), -32600],
      ['{not json', -32700],
      ['', -32700],
      [JSON.stringify({ id: 1, method: 'ping' }), -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: 1 }), -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }), -32600],
      ['"just a string"', -32600],
    ];
    for (const [rawBody, code] of cases) {
      const r = await mcpRpc(key, 'ping', undefined, { rawBody });
      expect(r.status, rawBody).toBe(400);
      expect(r.json, rawBody).toMatchObject({ jsonrpc: '2.0', id: null, error: { code } });
    }
    const big = await mcpRpc(key, 'ping', undefined, { rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(1_048_576) } }) });
    expect(big.status).toBe(400);
    expect(big.json.id).toBeNull();
  });

  it('GET and DELETE -> 405', async () => {
    const { key } = await mcpSetup();
    for (const httpMethod of ['GET', 'DELETE']) {
      const r = await mcpRpc(key, 'ping', undefined, { httpMethod });
      expect(r.status).toBe(405);
      expect(r.headers.get('Allow')).toBe('POST');
    }
  });

  it('foreign Origin -> 403; same Origin -> 200', async () => {
    const { key } = await mcpSetup();
    const foreign = await mcpRpc(key, 'ping', undefined, { headers: { Origin: 'https://evil.example' } });
    expect(foreign.status).toBe(403);
    expect(foreign.json).toEqual({ error: 'forbidden_origin' });
    expect((await mcpRpc(key, 'ping', undefined, { headers: { Origin: BASE } })).status).toBe(200);
  });

  it('unsupported MCP-Protocol-Version header -> 400', async () => {
    const { key } = await mcpSetup();
    expect((await mcpRpc(key, 'ping', undefined, { headers: { 'MCP-Protocol-Version': '2024-01-01' } })).status).toBe(400);
    expect((await mcpRpc(key, 'ping', undefined, { headers: { 'MCP-Protocol-Version': '2025-06-18' } })).status).toBe(200);
  });

  it('role change applies on next request', async () => {
    const { w, key, userId } = await mcpSetup('agent');
    const before = await resolveMcpCaller(env.DB, `Bearer ${key}`);
    if (!('caller' in before)) throw new Error('expected a caller');
    expect([...before.caller.perms].sort()).toEqual(['directory', 'note', 'read', 'write']);
    expect(before.caller.actor).toEqual({ type: 'agent', id: userId, name: before.caller.user.name, via: 'mcp' });
    expect((await w.browser.post(`/settings/team/${userId}/role`, { role: 'collaborator' })).status).toBe(303);
    const after = await resolveMcpCaller(env.DB, `Bearer ${key}`);
    if (!('caller' in after)) throw new Error('expected a caller');
    expect(after.caller.role).toBe('collaborator');
    expect(after.caller.perms.has('write')).toBe(false);
    expect([...after.caller.perms].sort()).toEqual(['note', 'read']);
  });

  it('effectivePerms matrix', () => {
    const sorted = (s: Set<string>) => [...s].sort();
    expect(sorted(effectivePerms('read', 'collaborator'))).toEqual(['read']);
    expect(sorted(effectivePerms('read', 'agent'))).toEqual(['directory', 'read']);
    expect(sorted(effectivePerms('read', 'admin'))).toEqual(['directory', 'read']);
    expect(sorted(effectivePerms('read', 'owner'))).toEqual(['directory', 'read']);
    expect(sorted(effectivePerms('read_write', 'collaborator'))).toEqual(['note', 'read']);
    expect(sorted(effectivePerms('read_write', 'agent'))).toEqual(['directory', 'note', 'read', 'write']);
    expect(sorted(effectivePerms('read_write', 'admin'))).toEqual(['directory', 'note', 'read', 'write']);
    expect(sorted(effectivePerms('read_write', 'owner'))).toEqual(['directory', 'note', 'read', 'write']);
  });

  it('audit actor name gets " via MCP"', async () => {
    const { w } = await mcpSetup();
    const ws = scoped(env.DB, w.workspaceId);
    await auditStmt(ws, null, { type: 'agent', id: w.userId, name: 'Jane', via: 'mcp' }, 'test.mcp').run();
    await auditStmt(ws, null, { type: 'agent', id: w.userId, name: 'Jane' }, 'test.ui').run();
    const rows = await ws.all<{ action: string; actor_name: string }>("SELECT action, actor_name FROM audit_log WHERE workspace_id = ?1 AND action LIKE 'test.%' ORDER BY action");
    expect(rows).toEqual([
      { action: 'test.mcp', actor_name: 'Jane via MCP' },
      { action: 'test.ui', actor_name: 'Jane' },
    ]);
  });

  it('rate limits at 120 requests per minute per key', async () => {
    const { w, key } = await mcpSetup();
    // Pre-fill this window's counter instead of sending 120 requests.
    const t = Date.now();
    const row = await env.DB.prepare('SELECT id FROM api_keys WHERE workspace_id = ?1 AND kind = ?2').bind(w.workspaceId, 'mcp').first<{ id: string }>();
    await env.DB.prepare('INSERT INTO rate_limits (workspace_id, key, window_start, count) VALUES (?1, ?2, ?3, 120)')
      .bind(w.workspaceId, `mcp:${row!.id}`, t - (t % 60_000))
      .run();
    expect((await mcpRpc(key, 'ping')).status).toBe(429);
  });
});
