-- When each agent last opened each ticket, for "new activity" markers.
CREATE TABLE ticket_reads (
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, ticket_id, user_id)
);
