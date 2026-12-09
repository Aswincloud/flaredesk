-- People copied on a ticket. They receive public replies and can reply into
-- the thread (their replies thread via In-Reply-To).
CREATE TABLE ticket_ccs (
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (ticket_id, email)
);
CREATE INDEX ticket_ccs_ws ON ticket_ccs(workspace_id, ticket_id);
