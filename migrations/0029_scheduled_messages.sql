-- Replies and notes scheduled to be sent later by the cron.
CREATE TABLE scheduled_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  public INTEGER NOT NULL,
  status_after TEXT,
  send_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX scheduled_messages_due ON scheduled_messages(workspace_id, send_at);
CREATE INDEX scheduled_messages_ticket ON scheduled_messages(workspace_id, ticket_id);
