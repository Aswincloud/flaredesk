import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { makeWorkspace } from './helpers';

describe('assign on reply', () => {
  it('assigns an unassigned ticket to the replying agent when enabled', async () => {
    const w = await makeWorkspace();
    const assignee = async (n: number) =>
      (await env.DB.prepare('SELECT assignee_id FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ assignee_id: string | null }>())!.assignee_id;
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'One', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/1/messages', { body: 'reply while off', kind: 'reply' });
    expect(await assignee(1)).toBeNull();

    await env.DB.prepare('UPDATE workspaces SET assign_on_reply = 1 WHERE id = ?1').bind(w.workspaceId).run();
    await w.browser.post('/tickets/1/messages', { body: 'just a note', kind: 'note' });
    expect(await assignee(1)).toBeNull();
    await w.browser.post('/tickets/1/messages', { body: 'a real reply', kind: 'reply' });
    expect(await assignee(1)).toBe(w.userId);
    expect(await (await w.browser.get('/settings')).text()).toMatch(/name="assign_on_reply" value="1" checked/);
  });
});
