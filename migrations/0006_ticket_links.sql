-- Relations between tickets. `related` is symmetric (one row, queried both
-- ways); `merged_into` points from the closed source ticket to the survivor;
-- `split_from` points from a new ticket to the one it was split out of.
CREATE TABLE ticket_links (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  other_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('related','merged_into','split_from')),
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, ticket_id, other_id, kind)
);
CREATE INDEX ticket_links_ticket ON ticket_links(workspace_id, ticket_id);
CREATE INDEX ticket_links_other ON ticket_links(workspace_id, other_id);
