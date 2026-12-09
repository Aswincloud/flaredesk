-- In-app notifications for agents (assignments, requester replies, mentions, SLA).
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  ticket_id TEXT,
  kind TEXT NOT NULL,                     -- assigned | reply | mention | sla
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX notifications_user ON notifications(workspace_id, user_id, read_at, created_at);
