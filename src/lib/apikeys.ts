import { randomToken, sha256Hex } from './crypto';
import { newId, now, type Scoped } from './db';

// Keys look like `fdk_<8 char prefix>_<secret>`. Only the SHA-256 is stored;
// the prefix is kept in clear so admins can tell keys apart.

export interface ApiKeyRow {
  id: string;
  workspace_id: string;
  name: string;
  prefix: string;
}

export async function createApiKey(ws: Scoped, name: string, createdBy: string | null): Promise<{ id: string; key: string; prefix: string }> {
  const prefix = randomToken(6).replace(/[-_]/g, 'x').slice(0, 8);
  const key = `fdk_${prefix}_${randomToken(32)}`;
  const id = newId();
  await ws.run(
    'INSERT INTO api_keys (workspace_id, id, name, prefix, key_hash, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    id,
    name.slice(0, 100),
    prefix,
    await sha256Hex(key),
    createdBy,
    now(),
  );
  return { id, key, prefix };
}

export async function findApiKey(db: D1Database, key: string): Promise<ApiKeyRow | null> {
  if (!/^fdk_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}$/.test(key)) return null;
  // Unscoped by necessity: the key identifies the workspace.
  const row = await db
    .prepare('SELECT id, workspace_id, name, prefix FROM api_keys WHERE key_hash = ?1 AND revoked_at IS NULL')
    .bind(await sha256Hex(key))
    .first<ApiKeyRow>();
  return row;
}
