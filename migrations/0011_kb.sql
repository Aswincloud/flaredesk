-- Knowledge base articles, public per workspace when published.
CREATE TABLE articles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,                     -- Markdown subset, rendered by src/lib/markdown.ts
  category TEXT,
  published INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  author_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (workspace_id, slug)
);
CREATE INDEX articles_ws_pub ON articles(workspace_id, published, category);
