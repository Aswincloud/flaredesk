-- Macros can also tag the ticket and assign it to the agent using them.
ALTER TABLE macros ADD COLUMN add_tags TEXT;
ALTER TABLE macros ADD COLUMN assign_self INTEGER NOT NULL DEFAULT 0;
