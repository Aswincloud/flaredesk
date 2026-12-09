-- Business hours for SLA targets (JSON, see src/lib/hours.ts). NULL = 24/7.
ALTER TABLE workspaces ADD COLUMN business_hours TEXT;
