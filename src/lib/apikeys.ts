import { randomToken, sha256Hex } from './crypto';
import { newId, now, type Scoped } from './db';

// Keys look like `fdk_<8 char prefix>_<secret>`. Only the SHA-256 is stored;
// the prefix is kept in clear so admins can tell keys apart.

export type KeyScope = 'read' | 'read_write';
// 'workspace' keys talk to /api/v1; 'mcp' keys are personal and only work on the MCP endpoint.
export type KeyKind = 'workspace' | 'mcp';

export function isKeyScope(v: unknown): v is KeyScope {
  return v === 'read' || v === 'read_write';
}

export interface ApiKeyRow {
  id: string;
  workspace_id: string;
  name: string;
  prefix: string;
  scope: KeyScope;
  kind: KeyKind;
  user_id: string | null;
  expires_at: number | null;
  last_used_at: number | null;
}

export async function createApiKey(
  ws: Scoped,
  name: string,
  createdBy: string | null,
  opts: { scope?: KeyScope; kind?: KeyKind; userId?: string; expiresAt?: number } = {},
): Promise<{ id: string; key: string; prefix: string }> {
  const prefix = randomToken(6).replace(/[-_]/g, 'x').slice(0, 8);
  const key = `fdk_${prefix}_${randomToken(32)}`;
  const id = newId();
  await ws.run(
    'INSERT INTO api_keys (workspace_id, id, name, prefix, key_hash, created_by, created_at, scope, kind, user_id, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)',
    id,
    name.slice(0, 100),
    prefix,
    await sha256Hex(key),
    createdBy,
    now(),
    opts.scope ?? 'read_write',
    opts.kind ?? 'workspace',
    opts.userId ?? null,
    opts.expiresAt ?? null,
  );
  return { id, key, prefix };
}

export async function findApiKey(db: D1Database, key: string, kind: KeyKind = 'workspace'): Promise<ApiKeyRow | null> {
  if (!/^fdk_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}$/.test(key)) return null;
  // Unscoped by necessity: the key identifies the workspace.
  const row = await db
    .prepare(
      'SELECT id, workspace_id, name, prefix, scope, kind, user_id, expires_at, last_used_at FROM api_keys WHERE key_hash = ?1 AND kind = ?2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?3)',
    )
    .bind(await sha256Hex(key), kind, now())
    .first<ApiKeyRow>();
  return row;
}

/** Expiry choices (days) offered for personal MCP keys; there is deliberately no "never". */
export const MCP_KEY_DAYS = [30, 90, 365] as const;
/** Active (not revoked, not expired) personal MCP keys one member may hold at once. */
export const MAX_MCP_KEYS = 10;

export interface McpKeyRow {
  id: string;
  name: string;
  prefix: string;
  scope: KeyScope;
  user_id: string;
  user_name: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

/**
 * Personal MCP keys of the workspace, or of one member when `userId` is given.
 * Active keys come first so the list stays useful once old ones pile up.
 */
export async function listMcpKeys(ws: Scoped, userId?: string): Promise<McpKeyRow[]> {
  const t = now();
  return ws.all<McpKeyRow>(
    `SELECT k.id, k.name, k.prefix, k.scope, k.user_id, u.name AS user_name, k.created_at, k.expires_at, k.last_used_at, k.revoked_at
     FROM api_keys k JOIN users u ON u.workspace_id = k.workspace_id AND u.id = k.user_id
     WHERE k.workspace_id = ?1 AND k.kind = 'mcp' AND (?2 IS NULL OR k.user_id = ?2)
     ORDER BY (k.revoked_at IS NOT NULL OR (k.expires_at IS NOT NULL AND k.expires_at <= ?3)), k.created_at DESC`,
    userId ?? null,
    t,
  );
}

/** How many keys a member can still use right now. */
export async function countActiveMcpKeys(ws: Scoped, userId: string): Promise<number> {
  const r = await ws.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ?1 AND kind = 'mcp' AND user_id = ?2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?3)",
    userId,
    now(),
  );
  return r?.n ?? 0;
}
