-- Rules can also run when a ticket breaches its SLA. SQLite cannot alter a
-- CHECK constraint, so the table is rebuilt with the wider event list.
CREATE TABLE rules_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('created','updated','breached')),
  conditions TEXT NOT NULL,
  actions TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
INSERT INTO rules_new (id, workspace_id, name, event, conditions, actions, active, position, run_count, created_at)
  SELECT id, workspace_id, name, event, conditions, actions, active, position, run_count, created_at FROM rules;
DROP TABLE rules;
ALTER TABLE rules_new RENAME TO rules;
CREATE INDEX rules_ws_event ON rules(workspace_id, event, active, position);
