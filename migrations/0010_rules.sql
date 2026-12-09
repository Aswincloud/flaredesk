-- Automation rules: "when a ticket is created/updated and all conditions
-- match, apply the actions". Conditions and actions are small JSON arrays
-- validated by src/lib/rules.ts before they are stored.
CREATE TABLE rules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('created','updated')),
  conditions TEXT NOT NULL,
  actions TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX rules_ws_event ON rules(workspace_id, event, active, position);
