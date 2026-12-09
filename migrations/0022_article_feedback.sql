-- Was this article helpful? counters.
ALTER TABLE articles ADD COLUMN helpful_yes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN helpful_no INTEGER NOT NULL DEFAULT 0;
