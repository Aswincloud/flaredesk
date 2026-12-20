import { findApiKey, type ApiKeyRow, type KeyScope } from './apikeys';
import type { Actor } from './audit';
import type { Role, UserRow, WorkspaceRow } from './context';
import { scoped, type Scoped } from './db';

// Who is calling the MCP endpoint. A personal MCP key acts as its owner, but
// only within what both the key's scope and the owner's *current* role allow:
// role and membership are read on every request, so a demotion or removal
// takes effect on the next call without touching the key.

/**
 * What an MCP tool may need: reading tickets and the team, reading contacts and
 * articles (`directory`, which collaborators cannot open in the UI), adding
 * internal notes, or changing tickets and writing to customers.
 */
export type McpPerm = 'read' | 'directory' | 'note' | 'write';

export interface McpCaller {
  key: ApiKeyRow;
  ws: Scoped;
  workspace: WorkspaceRow;
  user: UserRow;
  role: Role;
  perms: Set<McpPerm>;
  actor: Actor;
}

export const MCP_DISABLED_MESSAGE = 'MCP is disabled for this workspace. An admin can enable it in Settings -> MCP.';

/**
 * Key scope intersected with the owner's role: collaborators may only read tickets and
 * add internal notes, as in the UI, where contacts and the knowledge base are closed to them.
 */
export function effectivePerms(scope: KeyScope, role: Role): Set<McpPerm> {
  if (role === 'collaborator') return new Set<McpPerm>(scope === 'read' ? ['read'] : ['read', 'note']);
  if (scope === 'read') return new Set<McpPerm>(['read', 'directory']);
  return new Set<McpPerm>(['read', 'directory', 'note', 'write']);
}

/**
 * Resolves the Authorization header to a caller. Order matters and is part of
 * the contract: a bad key is 401 before anything about the workspace is
 * revealed; a disabled workspace is 403 so admins can tell "off" from "dead
 * key"; a key whose owner left the team is 401 because it will never work again.
 */
export async function resolveMcpCaller(
  db: D1Database,
  authHeader: string | undefined,
): Promise<{ caller: McpCaller } | { status: 401 | 403; message: string }> {
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader ?? '');
  const key = m ? await findApiKey(db, m[1]!, 'mcp') : null;
  if (!key || !key.user_id) return { status: 401, message: 'Missing or invalid MCP key. Send `Authorization: Bearer fdk_…` with a personal MCP key.' };
  const ws = scoped(db, key.workspace_id);
  const workspace = await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1');
  if (!workspace || workspace.mcp_enabled !== 1) return { status: 403, message: MCP_DISABLED_MESSAGE };
  const member = await ws.first<UserRow & { role: Role }>(
    `SELECT u.id, u.email, u.name, m.role FROM memberships m JOIN users u ON u.id = m.user_id AND u.workspace_id = m.workspace_id
     WHERE m.workspace_id = ?1 AND m.user_id = ?2`,
    key.user_id,
  );
  if (!member) return { status: 401, message: 'The owner of this MCP key is no longer a member of the workspace.' };
  const { role, ...user } = member;
  return {
    caller: {
      key,
      ws,
      workspace,
      user,
      role,
      perms: effectivePerms(key.scope, role),
      actor: { type: 'agent', id: user.id, name: user.name, via: 'mcp' },
    },
  };
}
