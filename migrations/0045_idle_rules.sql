-- Time-based rules: "when a ticket has had no activity for N hours". The
-- CHECK constraint needs the new event, so the table is rebuilt again.
CREATE TABLE rules_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('created','updated','breached','idle')),
  idle_hours INTEGER,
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

-- When an idle rule last looked at a ticket. A ticket is looked at again only
-- after it has changed since (updated_at > checked_at), so each quiet spell
-- fires a rule at most once and non-matching tickets are not rescanned.
CREATE TABLE rule_checks (
  workspace_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, rule_id, ticket_id)
);
