-- Sample tickets are tracked by a flag, not by their tag: a tag can be copied
-- onto real tickets (merge, rules, agents), and removing sample data must
-- never delete a real ticket.
ALTER TABLE tickets ADD COLUMN is_sample INTEGER NOT NULL DEFAULT 0;
UPDATE tickets SET is_sample = 1
WHERE channel = 'web'
  AND id IN (SELECT ticket_id FROM ticket_tags WHERE ticket_tags.workspace_id = tickets.workspace_id AND tag = 'sample')
  AND contact_id IN (
    SELECT id FROM contacts WHERE contacts.workspace_id = tickets.workspace_id
      AND email IN ('riley@example.com', 'sam@example.com', 'jordan@example.com', 'alex@example.com', 'casey@example.com')
  );
