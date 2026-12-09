-- Per-organization SLA: targets scaled to this percentage of the workspace's
-- per-priority targets (50 = twice as fast). NULL means the standard targets.
ALTER TABLE organizations ADD COLUMN sla_percent INTEGER;
