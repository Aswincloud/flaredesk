-- Single sign-on with Google / Microsoft. An identity is the provider's stable
-- user id, linked to one agent in one workspace. SSO never creates agents on
-- its own: rows are added when an existing agent (matched by a verified
-- email), an invitee or a signed-in agent links one.
CREATE TABLE user_identities (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google','microsoft')),
  provider_user_id TEXT NOT NULL,
  email TEXT NOT NULL,                    -- as reported at link time; shown on the account page
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  UNIQUE (workspace_id, provider, provider_user_id)
);
-- Sign-in looks an identity up across workspaces (it is what tells us the workspace).
CREATE INDEX user_identities_provider ON user_identities(provider, provider_user_id);
CREATE INDEX user_identities_user ON user_identities(workspace_id, user_id);

-- Broker relays are valid for two minutes and the broker does not burn them, so
-- every relay nonce we accept is recorded here once. Install-wide ('' workspace,
-- like rate_limits): a relay is checked before we know any workspace.
CREATE TABLE sso_used_nonces (
  workspace_id TEXT NOT NULL DEFAULT '',
  id TEXT PRIMARY KEY,                    -- SHA-256 of the nonce
  expires_at INTEGER NOT NULL
);
