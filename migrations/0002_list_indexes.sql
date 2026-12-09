-- Indexes for the ticket list's common filters and sorts. Every list query is
-- workspace-scoped, so workspace_id leads each index.
CREATE INDEX IF NOT EXISTS tickets_ws_assignee ON tickets(workspace_id, assignee_id, status);
CREATE INDEX IF NOT EXISTS tickets_ws_updated ON tickets(workspace_id, updated_at);
CREATE INDEX IF NOT EXISTS tickets_ws_created ON tickets(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS tickets_ws_priority ON tickets(workspace_id, priority, status);
-- Cron scans open tickets for SLA breaches and solved tickets for auto-close.
CREATE INDEX IF NOT EXISTS tickets_ws_solved ON tickets(workspace_id, status, solved_at);
CREATE INDEX IF NOT EXISTS contacts_ws_name ON contacts(workspace_id, name);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(workspace_id, user_id);
