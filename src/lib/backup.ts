import type { Env } from '../env';
import type { WorkspaceRow } from './context';
import type { Scoped } from './db';
import { exportWorkspace } from './transfer';

// Daily JSON backups of each workspace to R2 (the same document as Settings ->
// Import & export), keeping the newest KEEP. They complement D1 Time Travel and
// cover what `wrangler d1 export` can't (it refuses databases with FTS tables).

export const KEEP = 7;
const prefix = (workspaceId: string) => `backups/${workspaceId}/`;
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface BackupInfo {
  day: string;
  size: number;
}

export async function listBackups(env: Env, workspaceId: string): Promise<BackupInfo[]> {
  if (!env.FILES) return [];
  const res = await env.FILES.list({ prefix: prefix(workspaceId), limit: 100 });
  return res.objects
    .map((o) => ({ day: o.key.slice(prefix(workspaceId).length).replace(/\.json$/, ''), size: o.size }))
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.day))
    .sort((a, b) => b.day.localeCompare(a.day));
}

export async function getBackup(env: Env, workspaceId: string, day: string): Promise<R2ObjectBody | null> {
  if (!env.FILES || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return env.FILES.get(`${prefix(workspaceId)}${day}.json`);
}

/** Writes today's backup (overwriting a same-day one when forced) and prunes old ones. */
export async function backupWorkspace(env: Env, ws: Scoped, w: WorkspaceRow, at: number, force = false): Promise<boolean> {
  if (!env.FILES) return false;
  const key = `${prefix(w.id)}${dayOf(at)}.json`;
  if (!force && (await env.FILES.head(key))) return false;
  const doc = await exportWorkspace(ws, { name: w.name, slug: w.slug });
  await env.FILES.put(key, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
  const all = await listBackups(env, w.id);
  const old = all.slice(KEEP).map((b) => `${prefix(w.id)}${b.day}.json`);
  if (old.length) await env.FILES.delete(old);
  return true;
}
