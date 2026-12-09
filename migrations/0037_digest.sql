-- Opt-in daily summary email.
ALTER TABLE users ADD COLUMN digest INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workspaces ADD COLUMN digest_sent_on TEXT;
