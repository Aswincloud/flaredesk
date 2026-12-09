-- Collaborators: teammates (e.g. engineers) who can read tickets and add
-- internal notes but never reply to customers or change tickets. SQLite cannot
-- alter a CHECK constraint, so memberships and invites are rebuilt.
CREATE TABLE memberships_new (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner','admin','agent','collaborator')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
INSERT INTO memberships_new (workspace_id, user_id, role, created_at)
  SELECT workspace_id, user_id, role, created_at FROM memberships;
DROP TABLE memberships;
ALTER TABLE memberships_new RENAME TO memberships;

CREATE TABLE invites_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','agent','collaborator')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
INSERT INTO invites_new (id, workspace_id, email, role, token_hash, expires_at, accepted_at, created_by, created_at)
  SELECT id, workspace_id, email, role, token_hash, expires_at, accepted_at, created_by, created_at FROM invites;
DROP TABLE invites;
ALTER TABLE invites_new RENAME TO invites;
