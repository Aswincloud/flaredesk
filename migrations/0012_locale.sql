-- Language for customer-facing pages and emails (see src/lib/i18n.ts).
ALTER TABLE workspaces ADD COLUMN locale TEXT NOT NULL DEFAULT 'en';
