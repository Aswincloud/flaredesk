-- Saved ticket-list filters. Personal by default; `shared = 1` shows the view to
-- the whole workspace (only admins can share).
CREATE TABLE saved_views (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  query TEXT NOT NULL,                    -- normalised list query string, e.g. status=open&tag=billing
  shared INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX saved_views_ws_user ON saved_views(workspace_id, user_id);
