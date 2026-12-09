-- Custom ticket fields (e.g. "Order number", "Plan").
CREATE TABLE custom_fields (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  key TEXT NOT NULL,                      -- stable machine name used by the API
  label TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('text','number','select')),
  options TEXT,                           -- JSON array of strings for select
  public INTEGER NOT NULL DEFAULT 0,      -- shown on the public web form
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, key)
);

CREATE TABLE ticket_field_values (
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (ticket_id, field_id)
);
CREATE INDEX ticket_field_values_ws ON ticket_field_values(workspace_id, field_id, value);
