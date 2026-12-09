import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

describe('onboarding', () => {
  it('shows a getting-started checklist that tracks progress', async () => {
    const w = await makeWorkspace();
    const html = await (await w.browser.get('/settings/start')).text();
    expect(html).toContain('Getting started');
    expect(html).toContain('1 of 4 steps done');
    expect(html).toContain('Add sample tickets');

    await w.browser.post('/settings/team/invite', { email: 'new@example.com', role: 'agent' });
    const after = await (await w.browser.get('/settings/start')).text();
    expect(after).toContain('2 of 4 steps done');
  });

  it('adds and removes sample data without emailing anyone or touching real tickets', async () => {
    const w = await makeWorkspace();
    const real = await w.browser.post('/tickets/new', { email: 'real@customer.test', subject: 'Real one', body: 'keep me', priority: 'normal' });
    expect(real.status).toBe(303);

    const add = await w.browser.post('/settings/start/sample', { action: 'add' });
    expect(add.headers.get('Location')).toBe('/settings/start?sample=added');
    const list = await (await w.browser.get('/tickets?status=all')).text();
    expect(list).toContain('Cannot log in after password reset');
    expect(list).toContain('Real one');

    // Adding twice does not duplicate.
    await w.browser.post('/settings/start/sample', { action: 'add' });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM ticket_tags WHERE workspace_id = ?1 AND tag = 'sample'").bind(w.workspaceId).first<{ n: number }>();
    expect(n!.n).toBe(5);

    const mail = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND to_addr LIKE '%@example.com'")
      .bind(w.workspaceId)
      .first<{ n: number }>();
    expect(mail!.n).toBe(0);

    const remove = await w.browser.post('/settings/start/sample', { action: 'remove' });
    expect(remove.headers.get('Location')).toBe('/settings/start?sample=removed');
    const left = await env.DB.prepare('SELECT subject FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).all<{ subject: string }>();
    expect(left.results.map((r) => r.subject)).toEqual(['Real one']);
    const contacts = await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1 AND email = 'riley@example.com'").bind(w.workspaceId).first<{ n: number }>();
    expect(contacts!.n).toBe(0);
  });

  it('requires a signed-in admin', async () => {
    const anon = await new Browser().get('/settings/start');
    expect(anon.status).toBe(303);
    const post = await new Browser().post('/settings/start/sample', { action: 'add' });
    expect(post.status).toBe(303);
    expect(post.headers.get('Location')).toBe('/login');
  });
});
