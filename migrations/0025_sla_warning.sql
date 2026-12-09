-- The due time an SLA warning was last sent for (a new due time can warn again).
ALTER TABLE tickets ADD COLUMN sla_warned_for INTEGER;
