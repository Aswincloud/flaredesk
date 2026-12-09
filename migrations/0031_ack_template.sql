-- Optional custom text for the acknowledgement email (NULL = translated default).
ALTER TABLE workspaces ADD COLUMN ack_template TEXT;
