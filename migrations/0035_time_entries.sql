-- Time logged by agents against tickets.
CREATE TABLE time_entries (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX time_entries_ticket ON time_entries (workspace_id, ticket_id);
CREATE INDEX time_entries_created ON time_entries (workspace_id, created_at);
