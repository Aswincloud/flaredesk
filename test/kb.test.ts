import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { excerpt, renderMarkdown } from '../src/lib/markdown';
import { Browser, inviteAgent, makeWorkspace } from './helpers';

describe('markdown subset', () => {
  it('renders headings, lists, code and links', () => {
    const html = renderMarkdown('# Reset\nUse **Settings**.\n\n- one\n- two\n\n1. first\n\n```\n<b>x</b>\n```\nSee [docs](https://example.com/a) or `cmd`.');
    expect(html).toContain('<h2>Reset</h2>');
    expect(html).toContain('<strong>Settings</strong>');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('<ol><li>first</li></ol>');
    expect(html).toContain('<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>');
    expect(html).toContain('<a href="https://example.com/a" rel="noopener noreferrer nofollow">docs</a>');
    expect(html).toContain('<code>cmd</code>');
  });

  it('never lets HTML or script URLs through', () => {
    const html = renderMarkdown('<script>alert(1)</script>\n[x](javascript:alert(1)) <img src=x onerror=alert(1)> **<i>b</i>**');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href="javascript');
    expect(html).toContain('&lt;script&gt;');
    expect(excerpt('# Title\n\nSome **bold** [link](https://x.y) text', 100)).toBe('Title Some bold link text');
  });
});

describe('knowledge base', () => {
  it('lets agents write articles that appear publicly only when published', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'kb-agent@example.com');
    const create = await agent.post('/kb/new', { title: 'How to reset your password', category: 'Account', body: 'Click **Forgot password**.\n\n- Step one', published: '1' });
    expect(create.status).toBe(303);
    await agent.post('/kb/new', { title: 'Internal draft', body: 'secret', category: '' });

    const anon = new Browser();
    const home = await (await anon.get(`/w/${w.slug}/kb`)).text();
    expect(home).toContain('How to reset your password');
    expect(home).toContain('Account');
    expect(home).not.toContain('Internal draft');

    const article = await anon.get(`/w/${w.slug}/kb/how-to-reset-your-password`);
    expect(article.status).toBe(200);
    expect(await article.text()).toContain('<strong>Forgot password</strong>');
    expect((await anon.get(`/w/${w.slug}/kb/internal-draft`)).status).toBe(404);

    const search = await (await anon.get(`/w/${w.slug}/kb?q=forgot`)).text();
    expect(search).toContain('How to reset your password');

    // Web form suggests it and links to the help center.
    const form = await (await anon.get(`/w/${w.slug}/new`)).text();
    expect(form).toContain('Browse help articles');
    const suggest = await (await anon.get(`/w/${w.slug}/kb-suggest?subject=reset+password`)).text();
    expect(suggest).toContain('How to reset your password');
    expect(await (await anon.get(`/w/${w.slug}/kb-suggest?subject=draft`)).text()).toBe('');

    const views = await env.DB.prepare("SELECT views FROM articles WHERE workspace_id = ?1 AND slug = 'how-to-reset-your-password'").bind(w.workspaceId).first<{ views: number }>();
    expect(views!.views).toBe(1);
  });

  it('collects one helpful vote per visitor network per day', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/kb/new', { title: 'Vote me', body: 'x', published: '1' });
    const anon = new Browser();
    const page = await (await anon.get(`/w/${w.slug}/kb/vote-me`)).text();
    expect(page).toContain('Was this article helpful?');
    const res = await anon.post(`/w/${w.slug}/kb/vote-me/feedback`, { helpful: 'yes' });
    expect(res.headers.get('Location')).toBe(`/w/${w.slug}/kb/vote-me?voted=1`);
    await anon.post(`/w/${w.slug}/kb/vote-me/feedback`, { helpful: 'yes' });
    const a = await env.DB.prepare("SELECT helpful_yes, helpful_no FROM articles WHERE workspace_id = ?1 AND slug = 'vote-me'").bind(w.workspaceId).first();
    expect(a).toEqual({ helpful_yes: 1, helpful_no: 0 });
    expect(await (await w.browser.get('/kb')).text()).toContain('100%');
  });

  it('offers published articles in the composer to link in a reply', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/kb/new', { title: 'Linkable guide', body: 'x', published: '1' });
    await w.browser.post('/kb/new', { title: 'Hidden draft', body: 'x' });
    const t = await w.browser.post('/tickets/new', { email: 'k@example.com', subject: 'Need a link', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain('id="article-select"');
    expect(page).toContain(`value="https://desk.test/w/${w.slug}/kb/linkable-guide"`);
    expect(page).not.toContain('Hidden draft');
  });

  it('shows related articles from the same category and popular ones on the home', async () => {
    const w = await makeWorkspace();
    for (const title of ['Billing one', 'Billing two', 'Billing three']) await w.browser.post('/kb/new', { title, body: 'x', category: 'Billing', published: '1' });
    await w.browser.post('/kb/new', { title: 'Login help', body: 'x', category: 'Account', published: '1' });
    const anon = new Browser();
    const page = await (await anon.get(`/w/${w.slug}/kb/billing-one`)).text();
    expect(page).toContain('Related articles');
    expect(page).toContain('Billing two');
    expect(page).not.toContain('Login help');
    await anon.get(`/w/${w.slug}/kb/billing-two`);
    await anon.get(`/w/${w.slug}/kb/login-help`);
    expect(await (await anon.get(`/w/${w.slug}/kb`)).text()).toContain('Popular articles');
  });

  it('isolates articles between workspaces', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/kb/new', { title: 'A only', body: 'x', published: '1' });
    const id = (await env.DB.prepare('SELECT id FROM articles WHERE workspace_id = ?1').bind(a.workspaceId).first<{ id: string }>())!.id;
    expect((await b.browser.get(`/kb/${id}/edit`)).status).toBe(404);
    expect((await b.browser.post(`/kb/${id}/edit`, { title: 'pwn', body: 'x' })).status).toBe(404);
    expect((await b.browser.post(`/kb/${id}/delete`)).status).toBe(404);
    expect((await new Browser().get(`/w/${b.slug}/kb/a-only`)).status).toBe(404);
    expect(await (await b.browser.get('/kb')).text()).not.toContain('A only');
    expect((await new Browser().get('/kb')).status).toBe(303);
  });

  it('keeps published slugs stable and makes new slugs unique', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/kb/new', { title: 'Same title', body: 'x', published: '1' });
    await w.browser.post('/kb/new', { title: 'Same title', body: 'y' });
    const rows = await env.DB.prepare('SELECT id, slug FROM articles WHERE workspace_id = ?1 ORDER BY created_at, slug').bind(w.workspaceId).all<{ id: string; slug: string }>();
    expect(rows.results.map((r) => r.slug).sort()).toEqual(['same-title', 'same-title-2']);
    const pub = rows.results.find((r) => r.slug === 'same-title')!;
    await w.browser.post(`/kb/${pub.id}/edit`, { title: 'Renamed', body: 'x', published: '1' });
    const after = await env.DB.prepare('SELECT slug, title FROM articles WHERE id = ?1').bind(pub.id).first();
    expect(after).toEqual({ slug: 'same-title', title: 'Renamed' });
  });
});
