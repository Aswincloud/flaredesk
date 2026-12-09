-- Set once the requester has written from their mailbox with mail that passed
-- DMARC/DKIM. Web-form tickets show an "unverified sender" warning until then,
-- since anyone can type any address into the form.
ALTER TABLE tickets ADD COLUMN requester_verified INTEGER NOT NULL DEFAULT 0;
