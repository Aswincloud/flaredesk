import { describe, expect, it } from 'vitest';
import { inviteAgent, makeWorkspace } from './helpers';

describe('team workload', () => {
  it('lists open tickets per agent on the overview once there is a team', async () => {
    const w = await makeWorkspace();
    expect(await (await w.browser.get('/overview')).text()).not.toContain('Team workload');
    await inviteAgent(w, `t-${crypto.randomUUID().slice(0, 8)}@example.com`);
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Mine', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/1/update', { assignee: w.userId });
    const page = await (await w.browser.get('/overview')).text();
    const section = page.slice(page.indexOf('Team workload'));
    expect(section).toContain(`/tickets?assignee=${w.userId}`);
    expect(section).toMatch(/<td>1<\/td>/);
  });
});
