-- When the resolution clock was paused (ticket pending / on hold).
ALTER TABLE tickets ADD COLUMN sla_paused_at INTEGER;
