-- Optional delay before the satisfaction survey goes out.
ALTER TABLE workspaces ADD COLUMN csat_delay_hours INTEGER NOT NULL DEFAULT 0;
-- When a survey is waiting to be sent (NULL = already sent or nothing pending).
ALTER TABLE csat_ratings ADD COLUMN send_after INTEGER;
CREATE INDEX csat_ws_send_after ON csat_ratings(workspace_id, send_after);
