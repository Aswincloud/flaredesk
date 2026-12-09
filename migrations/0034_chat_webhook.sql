-- Slack-compatible chat notifications.
ALTER TABLE workspaces ADD COLUMN chat_webhook_url TEXT;
ALTER TABLE workspaces ADD COLUMN chat_events TEXT;
