-- Extra inbound addresses for a workspace (e.g. billing@ -> Billing group).
CREATE TABLE inbound_routes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  address TEXT NOT NULL UNIQUE,          -- unique across the install: it decides the workspace
  group_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX inbound_routes_ws ON inbound_routes(workspace_id);
