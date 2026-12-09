import { isAdmin, type Role } from './context';
import { newId, now, type Scoped } from './db';
import { filterQuery, normalizeFilter } from './search';

export interface SavedView {
  id: string;
  user_id: string;
  name: string;
  query: string;
  shared: number;
}

export const MAX_VIEWS_PER_USER = 30;

/** The agent's own views plus views shared with the whole workspace. */
export async function listViews(ws: Scoped, userId: string): Promise<SavedView[]> {
  return ws.all<SavedView>(
    'SELECT id, user_id, name, query, shared FROM saved_views WHERE workspace_id = ?1 AND (user_id = ?2 OR shared = 1) ORDER BY shared, name LIMIT 60',
    userId,
  );
}

/** Re-normalises the query so a saved view can only ever hold a valid list filter. */
export function canonicalViewQuery(raw: string): string {
  const params = Object.fromEntries(new URLSearchParams(raw.replace(/^\?/, '')));
  return filterQuery(normalizeFilter(params), { page: 1 });
}

export async function createView(ws: Scoped, userId: string, role: Role, name: string, rawQuery: string, shared: boolean): Promise<SavedView | string> {
  const clean = name.trim().slice(0, 60);
  if (!clean) return 'Give the view a name.';
  const n = await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM saved_views WHERE workspace_id = ?1 AND user_id = ?2', userId);
  if ((n?.n ?? 0) >= MAX_VIEWS_PER_USER) return `You can keep up to ${MAX_VIEWS_PER_USER} views. Delete one first.`;
  const view: SavedView = {
    id: newId(),
    user_id: userId,
    name: clean,
    query: canonicalViewQuery(rawQuery),
    // Only admins may put views in front of everyone.
    shared: shared && isAdmin(role) ? 1 : 0,
  };
  await ws.run(
    'INSERT INTO saved_views (workspace_id, id, user_id, name, query, shared, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    view.id,
    view.user_id,
    view.name,
    view.query,
    view.shared,
    now(),
  );
  return view;
}

/** Owners of a view can delete it; admins can also delete shared views. */
export async function deleteView(ws: Scoped, userId: string, role: Role, id: string): Promise<boolean> {
  const r =
    !isAdmin(role)
      ? await ws.run('DELETE FROM saved_views WHERE workspace_id = ?1 AND id = ?2 AND user_id = ?3', id, userId)
      : await ws.run('DELETE FROM saved_views WHERE workspace_id = ?1 AND id = ?2 AND (user_id = ?3 OR shared = 1)', id, userId);
  return (r.meta.changes ?? 0) > 0;
}
