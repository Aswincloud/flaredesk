-- Data retention: closed tickets older than this many days are deleted (0 = keep forever).
ALTER TABLE workspaces ADD COLUMN retention_days INTEGER NOT NULL DEFAULT 0;
