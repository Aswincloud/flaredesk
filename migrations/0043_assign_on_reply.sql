-- Assign an unassigned ticket to the agent who first replies publicly.
ALTER TABLE workspaces ADD COLUMN assign_on_reply INTEGER NOT NULL DEFAULT 0;
