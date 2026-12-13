import { env, exports } from 'cloudflare:workers';
import { createApiKey, type KeyScope } from '../src/lib/apikeys';
import type { Role } from '../src/lib/context';
import { scoped } from '../src/lib/db';
import { BASE, inviteAgent, makeWorkspace, uniq, type TestWorkspace } from './helpers';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Sends one JSON-RPC message to /api/mcp with a Bearer key. `rawBody` replaces the JSON body as is. */
export async function mcpRpc(
  key: string,
  method: string,
  params?: unknown,
  init: { id?: number | null; headers?: Record<string, string>; rawBody?: string; httpMethod?: string } = {},
): Promise<{ status: number; json: any; headers: Headers }> {
  const httpMethod = init.httpMethod ?? 'POST';
  const msg: Record<string, unknown> = { jsonrpc: '2.0', method };
  // `id: null` in init means "send a notification" (no id at all).
  if (init.id !== null) msg.id = init.id ?? 1;
  if (params !== undefined) msg.params = params;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...init.headers };
  if (key) headers.Authorization = `Bearer ${key}`;
  const hasBody = httpMethod !== 'GET' && httpMethod !== 'HEAD';
  const res = await exports.default.fetch(
    new Request(BASE + '/api/mcp', { method: httpMethod, headers, ...(hasBody ? { body: init.rawBody ?? JSON.stringify(msg) } : {}) }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

/**
 * Workspace with MCP enabled and a personal `mcp` key for a member of the given role.
 * The owner role uses the workspace owner; other roles invite a new member.
 */
export async function mcpSetup(role: Role = 'owner', scope: KeyScope = 'read_write'): Promise<{ w: TestWorkspace; key: string; userId: string }> {
  const w = await makeWorkspace();
  await env.DB.prepare('UPDATE workspaces SET mcp_enabled = 1 WHERE id = ?1').bind(w.workspaceId).run();
  let userId = w.userId;
  if (role !== 'owner') {
    const email = `${uniq('member')}@example.com`;
    await inviteAgent(w, email, role);
    const row = await env.DB.prepare('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2').bind(w.workspaceId, email).first<{ id: string }>();
    if (!row) throw new Error('invited member not found');
    userId = row.id;
  }
  const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'mcp test', userId, {
    scope,
    kind: 'mcp',
    userId,
    expiresAt: Date.now() + 90 * DAY_MS,
  });
  return { w, key, userId };
}
