-- Agents following a ticket get in-app notifications for new messages.
CREATE TABLE ticket_followers (
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (ticket_id, user_id)
);
CREATE INDEX ticket_followers_user ON ticket_followers(workspace_id, user_id);
