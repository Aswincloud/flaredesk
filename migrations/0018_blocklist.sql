-- Blocked senders: an exact address ("spam@example.net") or a whole domain
-- ("@example.net"). Mail and web-form requests from them are dropped.
CREATE TABLE blocked_senders (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  pattern TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, pattern)
);
