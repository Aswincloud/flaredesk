import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

// Third hardening pass: one regression test per finding in docs/security-review.md (#24 onwards).

describe('#24 a blocked sender cannot keep writing through an old portal link', () => {
  it('refuses portal replies once the requester is blocked', async () => {
    const w = await makeWorkspace();
    const v = new Browser();
    await v.get(`/w/${w.slug}/new`);
    const done = await (await v.post(`/w/${w.slug}/new`, { name: 'Pest', email: 'pest@nuisance.test', subject: 'hi', body: 'first' })).text();
    const link = /\/p\/[A-Za-z0-9_-]+/.exec(done)![0];
    // Before the block the link works.
    expect((await v.post(`${link}/t/1/reply`, { body: 'second' })).status).toBe(303);
    expect((await w.browser.post('/settings/blocked', { pattern: 'pest@nuisance.test' })).status).toBe(303);
    const res = await v.post(`${link}/t/1/reply`, { body: 'still here' });
    expect(res.status).toBe(403);
    const msgs = (await env.DB.prepare('SELECT body_text FROM messages WHERE workspace_id = ?1').bind(w.workspaceId).all<{ body_text: string }>()).results;
    expect(msgs.map((m) => m.body_text)).toContain('second');
    expect(msgs.map((m) => m.body_text)).not.toContain('still here');
  });
});
