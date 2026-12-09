-- Agents can mark themselves away; round robin skips them.
ALTER TABLE users ADD COLUMN away INTEGER NOT NULL DEFAULT 0;
