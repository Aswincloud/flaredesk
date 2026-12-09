-- Customer satisfaction: one survey per ticket, sent when it is solved.
ALTER TABLE workspaces ADD COLUMN csat_enabled INTEGER NOT NULL DEFAULT 1;

CREATE TABLE csat_ratings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  contact_id TEXT,
  assignee_id TEXT,                       -- who solved it, for per-agent reports
  token_hash TEXT NOT NULL UNIQUE,
  rating TEXT CHECK (rating IN ('good','bad')),
  comment TEXT,
  created_at INTEGER NOT NULL,
  rated_at INTEGER,
  UNIQUE (workspace_id, ticket_id)
);
CREATE INDEX csat_ws_rated ON csat_ratings(workspace_id, rated_at);
