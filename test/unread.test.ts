import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, inviteAgent, makeWorkspace } from './helpers';

const isUnread = (html: string, subject: string) => {
  const i = html.indexOf(subject);
  const row = html.lastIndexOf('<tr class="ticket-row', i);
  return html.slice(row, i).includes(' unread');
};

describe('new activity markers', () => {
  it('marks tickets with requester messages since the agent last opened them', async () => {
    const w = await makeWorkspace();
    await new Browser().post(`/w/${w.slug}/new`, { email: 'u@example.com', subject: 'Fresh request', body: 'hello' });
    expect(isUnread(await (await w.browser.get('/tickets')).text(), 'Fresh request')).toBe(true);
    await w.browser.get('/tickets/1');
    expect(isUnread(await (await w.browser.get('/tickets')).text(), 'Fresh request')).toBe(false);
    // Per agent: a colleague still sees it as new.
    const other = await inviteAgent(w, `o-${crypto.randomUUID().slice(0, 8)}@example.com`);
    expect(isUnread(await (await other.get('/tickets')).text(), 'Fresh request')).toBe(true);
    // A requester message later than the read marks it again.
    await env.DB.prepare('UPDATE ticket_reads SET seen_at = seen_at - 60000 WHERE workspace_id = ?1').bind(w.workspaceId).run();
    expect(isUnread(await (await w.browser.get('/tickets')).text(), 'Fresh request')).toBe(true);
  });
});
