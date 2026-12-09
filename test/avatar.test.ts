import { describe, expect, it } from 'vitest';
import { makeWorkspace } from './helpers';

describe('avatars', () => {
  it('shows initials for message authors and assignees', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'ann.lee@example.com', name: 'Ann Lee', subject: 'Avatar', body: 'x', priority: 'normal', assignee: w.userId });
    await w.browser.post('/tickets/1/update', { assignee: w.userId });
    const page = await (await w.browser.get('/tickets/1')).text();
    expect(page).toMatch(/<span class="avatar av-\d" aria-hidden="true">[A-Z]{1,2}<\/span>/);
    // Composer carries teammates' mention handles for @ suggestions.
    expect(page).toMatch(/data-mentions="\[\{&quot;n&quot;:&quot;[^&]+&quot;,&quot;h&quot;:&quot;[a-z0-9.]+&quot;\}/);
    expect(page).toContain('id="mention-list"');
    const list = await (await w.browser.get('/tickets')).text();
    expect(list).toContain('class="who"');
  });
});
