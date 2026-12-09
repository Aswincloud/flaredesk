-- Customer organizations. Contacts join one automatically when their email
-- domain matches the organization's domain.
CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  domain TEXT,                            -- e.g. "acme.com"; NULL = manual membership only
  notes TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, name)
);
CREATE UNIQUE INDEX organizations_ws_domain ON organizations(workspace_id, domain);

ALTER TABLE contacts ADD COLUMN organization_id TEXT;
CREATE INDEX contacts_ws_org ON contacts(workspace_id, organization_id);
