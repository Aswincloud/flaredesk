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
