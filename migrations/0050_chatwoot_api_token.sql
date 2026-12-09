-- Optional Chatwoot API access token (agent-bot or agent token). With it,
-- replies a requester writes through a ticket link are copied back into the
-- Chatwoot conversation as a private note. Kept in clear because we must send
-- it; it is never rendered back or logged.
ALTER TABLE workspaces ADD COLUMN chatwoot_api_token TEXT;
