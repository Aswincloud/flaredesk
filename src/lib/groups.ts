import type { Scoped } from './db';

export interface GroupRow {
  id: string;
  name: string;
  round_robin: number;
  last_assigned_user_id: string | null;
}

export interface GroupWithMembers extends GroupRow {
  member_ids: string[];
}

export async function listGroups(ws: Scoped): Promise<GroupRow[]> {
  return ws.all<GroupRow>('SELECT id, name, round_robin, last_assigned_user_id FROM groups WHERE workspace_id = ?1 ORDER BY name LIMIT 200');
}

export async function listGroupsWithMembers(ws: Scoped): Promise<GroupWithMembers[]> {
  const [groups, members] = await Promise.all([
    listGroups(ws),
    ws.all<{ group_id: string; user_id: string }>('SELECT group_id, user_id FROM group_members WHERE workspace_id = ?1'),
  ]);
  return groups.map((g) => ({ ...g, member_ids: members.filter((m) => m.group_id === g.id).map((m) => m.user_id) }));
}

export async function groupExists(ws: Scoped, id: string): Promise<boolean> {
  return !!(await ws.first('SELECT id FROM groups WHERE workspace_id = ?1 AND id = ?2', id));
}

/**
 * Next agent in the group's rotation, or null when the group has no round
 * robin or no members. Rotation order is stable (by user id) so adding a
 * member slots them in without resetting everyone else's turn.
 */
export async function nextRoundRobin(ws: Scoped, groupId: string): Promise<string | null> {
  // One statement picks and records the next member, so two tickets created
  // at the same moment can't both go to the same agent. Next = first member
  // after the last one assigned (works even if that member left), else wrap.
  // Agents who marked themselves away are skipped until they're back.
  const members = `SELECT gm.user_id FROM group_members gm
    JOIN memberships m ON m.workspace_id = gm.workspace_id AND m.user_id = gm.user_id AND m.role != 'collaborator'
    JOIN users u ON u.workspace_id = gm.workspace_id AND u.id = gm.user_id AND u.away = 0
    WHERE gm.workspace_id = ?1 AND gm.group_id = ?2`;
  const mode = await ws.first<{ round_robin: number }>('SELECT round_robin FROM groups WHERE workspace_id = ?1 AND id = ?2', groupId);
  if (mode?.round_robin === 2) {
    // Least busy: the available member with the fewest active tickets (ties by id).
    const pick = await ws.first<{ user_id: string }>(
      `SELECT m.user_id FROM (${members}) m
       ORDER BY (SELECT COUNT(*) FROM tickets t WHERE t.workspace_id = ?1 AND t.assignee_id = m.user_id AND t.status IN ('new','open','pending','on_hold')), m.user_id
       LIMIT 1`,
      groupId,
    );
    if (pick) await ws.run('UPDATE groups SET last_assigned_user_id = ?2 WHERE workspace_id = ?1 AND id = ?3', pick.user_id, groupId);
    return pick?.user_id ?? null;
  }
  const r = await ws.first<{ last_assigned_user_id: string | null }>(
    `UPDATE groups SET last_assigned_user_id = COALESCE(
       (SELECT MIN(user_id) FROM (${members}) WHERE groups.last_assigned_user_id IS NOT NULL AND user_id > groups.last_assigned_user_id),
       (SELECT MIN(user_id) FROM (${members})))
     WHERE workspace_id = ?1 AND id = ?2 AND round_robin = 1 AND EXISTS (${members})
     RETURNING last_assigned_user_id`,
    groupId,
  );
  return r?.last_assigned_user_id ?? null;
}
