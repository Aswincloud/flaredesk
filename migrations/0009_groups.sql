-- Groups (teams) of agents. A ticket can belong to one group; groups with
-- round robin hand unassigned tickets to their members in turn.
CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  round_robin INTEGER NOT NULL DEFAULT 0,
  last_assigned_user_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, name)
);

CREATE TABLE group_members (
  workspace_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX group_members_ws ON group_members(workspace_id, group_id);

ALTER TABLE tickets ADD COLUMN group_id TEXT;
CREATE INDEX tickets_ws_group ON tickets(workspace_id, group_id, status);

-- New tickets without an explicit group land here (NULL = none).
ALTER TABLE workspaces ADD COLUMN default_group_id TEXT;
