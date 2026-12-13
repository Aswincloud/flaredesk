ALTER TABLE api_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'read_write';
ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'workspace'; -- 'workspace' (REST) | 'mcp' (personal)
ALTER TABLE api_keys ADD COLUMN user_id TEXT;                           -- owner, set for kind = 'mcp'
ALTER TABLE api_keys ADD COLUMN expires_at INTEGER;                     -- NULL = never
ALTER TABLE workspaces ADD COLUMN mcp_enabled INTEGER NOT NULL DEFAULT 0;
