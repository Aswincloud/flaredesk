-- Full-text index over message bodies (FTS5, external content = messages).
-- The index stores only rowids + tokens; ticket and workspace come from the
-- messages row, so merges/splits (which update messages.ticket_id) need no
-- index maintenance.
CREATE VIRTUAL TABLE messages_fts USING fts5(
  body_text,
  content='messages',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);
INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');

CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body_text) VALUES (new.rowid, new.body_text);
END;
CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_text) VALUES ('delete', old.rowid, old.body_text);
END;
CREATE TRIGGER messages_fts_au AFTER UPDATE OF body_text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_text) VALUES ('delete', old.rowid, old.body_text);
  INSERT INTO messages_fts(rowid, body_text) VALUES (new.rowid, new.body_text);
END;
