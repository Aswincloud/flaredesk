-- Side conversations with third parties (replies come back as internal notes).
CREATE TABLE side_threads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  token TEXT NOT NULL,
  email TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, token)
);
CREATE INDEX side_threads_ticket ON side_threads(workspace_id, ticket_id);
