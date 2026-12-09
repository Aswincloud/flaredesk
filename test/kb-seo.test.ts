import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

describe('help center SEO', () => {
  it('lists published articles in a sitemap and describes article pages', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/kb/new', { title: 'Reset your password', body: 'Open **Settings** and choose reset.', published: '1' });
    await w.browser.post('/kb/new', { title: 'Draft secret', body: 'not yet', published: '' });
    const res = await new Browser().get(`/w/${w.slug}/kb/sitemap.xml`);
    expect(res.headers.get('Content-Type')).toContain('application/xml');
    const xml = await res.text();
    expect(xml).toContain(`/w/${w.slug}/kb/reset-your-password</loc>`);
    expect(xml).not.toContain('draft-secret');
    const page = await (await new Browser().get(`/w/${w.slug}/kb/reset-your-password`)).text();
    expect(page).toMatch(/<meta name="description" content="Open Settings and choose reset\.?"/);
    expect((await new Browser().get('/w/nope/kb/sitemap.xml')).status).toBe(404);
  });
});
