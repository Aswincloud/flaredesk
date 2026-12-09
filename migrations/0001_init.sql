-- flaredesk v0.1 schema.
-- Every table carries workspace_id so that every query can (and must) be
-- scoped to a tenant; see src/lib/db.ts. Timestamps are epoch milliseconds.

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,            -- equals id; kept so the scoping rule has no exceptions
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  ticket_seq INTEGER NOT NULL DEFAULT 0,
  email_from TEXT,
  inbound_address TEXT,
  auto_ack INTEGER NOT NULL DEFAULT 1,
  auto_close_days INTEGER NOT NULL DEFAULT 4,
  ai_triage INTEGER NOT NULL DEFAULT 1,
  chatwoot_token_hash TEXT,
  chatwoot_base_url TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, email)
);
CREATE INDEX users_email ON users(email);

CREATE TABLE memberships (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner','admin','agent')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,                    -- SHA-256 of the cookie token
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','agent')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE contacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT,
  email TEXT,
  phone TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, email)
);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','open','pending','on_hold','solved','closed')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  assignee_id TEXT,
  contact_id TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('email','web','api','chatwoot')),
  external_ref TEXT,                      -- e.g. chatwoot:<account>:<conversation>
  external_url TEXT,
  first_response_due_at INTEGER,
  resolution_due_at INTEGER,
  first_responded_at INTEGER,
  solved_at INTEGER,
  sla_breached_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (workspace_id, number)
);
CREATE INDEX tickets_ws_status ON tickets(workspace_id, status, updated_at);
CREATE INDEX tickets_ws_contact ON tickets(workspace_id, contact_id);
CREATE INDEX tickets_ws_external ON tickets(workspace_id, external_ref);

CREATE TABLE tags (
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (workspace_id, name)
);

CREATE TABLE ticket_tags (
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (ticket_id, tag)
);
CREATE INDEX ticket_tags_ws_tag ON ticket_tags(workspace_id, tag);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  author_type TEXT NOT NULL CHECK (author_type IN ('agent','contact','system')),
  author_id TEXT,
  author_name TEXT,
  public INTEGER NOT NULL DEFAULT 1,
  body_text TEXT NOT NULL DEFAULT '',
  body_html TEXT,
  email_message_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_ticket ON messages(workspace_id, ticket_id, created_at);
CREATE INDEX messages_email_id ON messages(workspace_id, email_message_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  message_id TEXT,
  r2_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX attachments_ticket ON attachments(workspace_id, ticket_id);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL,                   -- comma separated
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  webhook_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','success','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  response_code INTEGER,
  error TEXT,
  next_attempt_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX webhook_deliveries_ws ON webhook_deliveries(workspace_id, created_at);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT,
  actor_type TEXT NOT NULL,               -- agent | contact | system | api
  actor_id TEXT,
  actor_name TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_ticket ON audit_log(workspace_id, ticket_id, created_at);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ticket_id TEXT,
  to_addr TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  headers TEXT,
  driver TEXT NOT NULL,
  status TEXT NOT NULL,                   -- logged | sent | failed
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX outbox_ws ON outbox(workspace_id, created_at);

CREATE TABLE portal_tokens (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  ticket_id TEXT,                         -- when set, the token only grants this ticket
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE sla_policies (
  workspace_id TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('low','normal','high','urgent')),
  first_response_minutes INTEGER NOT NULL,
  resolution_minutes INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, priority)
);

-- Fixed-window counters for login / public form rate limiting.
CREATE TABLE rate_limits (
  workspace_id TEXT NOT NULL,             -- '' for install-wide limits such as login
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, key)
);
