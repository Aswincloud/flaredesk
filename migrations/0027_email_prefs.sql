-- Notification kinds an agent doesn't want by email (comma list); in-app always on.
ALTER TABLE users ADD COLUMN email_off TEXT;
