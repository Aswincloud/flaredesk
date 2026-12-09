-- Accent colour and logo for customer-facing pages.
ALTER TABLE workspaces ADD COLUMN brand_color TEXT;
ALTER TABLE workspaces ADD COLUMN brand_logo_key TEXT;
ALTER TABLE workspaces ADD COLUMN brand_version INTEGER NOT NULL DEFAULT 0;
