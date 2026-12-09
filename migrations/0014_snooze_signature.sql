-- Snooze: a ticket parked until a time; the cron reopens it then.
ALTER TABLE tickets ADD COLUMN snoozed_until INTEGER;
CREATE INDEX tickets_ws_snoozed ON tickets(workspace_id, snoozed_until);

-- Per-agent signature appended to public replies.
ALTER TABLE users ADD COLUMN signature TEXT;
