-- Total time a ticket's resolution clock has been paused, so recomputed
-- targets (priority changes) keep the credit.
ALTER TABLE tickets ADD COLUMN sla_paused_ms INTEGER NOT NULL DEFAULT 0;
-- Tickets already waiting when pausing shipped start their pause now-ish.
UPDATE tickets SET sla_paused_at = updated_at WHERE status IN ('pending', 'on_hold') AND sla_paused_at IS NULL;
-- Unread markers look up the latest requester message per ticket.
CREATE INDEX IF NOT EXISTS messages_ticket_author ON messages(workspace_id, ticket_id, author_type, created_at);
