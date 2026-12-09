-- Two-factor authentication (TOTP, RFC 6238) for agents.
ALTER TABLE users ADD COLUMN totp_secret TEXT;          -- base32; set once confirmed
ALTER TABLE users ADD COLUMN totp_pending TEXT;         -- base32 shown during setup, until confirmed
ALTER TABLE users ADD COLUMN totp_last_step INTEGER;    -- last accepted time step, so a code works once
ALTER TABLE users ADD COLUMN recovery_codes TEXT;       -- JSON array of SHA-256 hashes, each usable once

-- Password-verified logins waiting for the second factor (5 minutes).
CREATE TABLE login_challenges (
  id TEXT PRIMARY KEY,                    -- SHA-256 of the cookie token
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
