-- Password reset tokens: one-time, short-lived, stored only as a SHA-256 hash.
CREATE TABLE password_resets (
  id TEXT PRIMARY KEY,                    -- SHA-256 of the emailed token
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX password_resets_user ON password_resets(workspace_id, user_id);

-- Audit viewer lists the newest entries per workspace.
CREATE INDEX IF NOT EXISTS audit_ws_created ON audit_log(workspace_id, created_at);
