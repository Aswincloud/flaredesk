-- Canned responses ("macros"): a reply template with placeholders and an
-- optional status to set when the reply is sent.
CREATE TABLE macros (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  set_status TEXT,                        -- NULL = leave status unchanged
  is_note INTEGER NOT NULL DEFAULT 0,     -- insert as internal note instead of public reply
  usage_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX macros_ws_name ON macros(workspace_id, name);
