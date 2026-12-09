import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

describe('live portal thread', () => {
  it('polls for new public replies and stops once closed', async () => {
    const w = await makeWorkspace();
    const visitor = new Browser();
    const done = await (await visitor.post(`/w/${w.slug}/new`, { email: 'live@example.com', subject: 'Live?', body: 'Hello there' })).text();
    const link = /href="(?:https?:\/\/[^/"]+)?(\/p\/[^"]+)"/.exec(done)![1]!;
    const page = await (await visitor.get(`${link}/t/1`)).text();
    const poll = /hx-get="([^"]+\/thread\?n=1)"/.exec(page)![1]!.replace(/&amp;/g, '&');
    expect(page).toContain('hx-trigger="every 15s"');

    // Nothing new yet.
    expect((await visitor.get(poll)).status).toBe(204);

    await w.browser.post('/tickets/1/messages', { body: 'Agent answer here', kind: 'reply' });
    await w.browser.post('/tickets/1/messages', { body: 'secret internal', kind: 'note' });
    const fresh = await visitor.get(poll);
    expect(fresh.status).toBe(200);
    const html = await fresh.text();
    expect(html).toContain('Agent answer here');
    expect(html).not.toContain('secret internal');
    expect(html).toContain('thread?n=2');

    await w.browser.post('/tickets/1/update', { status: 'closed' });
    expect((await visitor.get(poll)).status).toBe(286);
    // A guessed or foreign token just stops the poller.
    const gone = await new Browser().get('/p/nope/t/1/thread?n=0');
    expect(gone.status).toBe(286);
    expect(gone.headers.get('HX-Reswap')).toBe('none');
  });
});
