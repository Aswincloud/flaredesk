import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

describe('embeddable help button', () => {
  it('serves a cross-origin loadable script pointing at the web form', async () => {
    const w = await makeWorkspace();
    const res = await new Browser().get(`/w/${w.slug}/widget.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/javascript');
    expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');
    expect(res.headers.get('X-FD-Embed')).toBeNull();
    const js = await res.text();
    expect(js).toContain(`/w/${w.slug}/new"`);
    // Label goes in via textContent, never innerHTML.
    expect(js).not.toContain('innerHTML');
    expect((await new Browser().get('/w/no-such-desk/widget.js')).status).toBe(404);
  });

  it('keeps same-origin CORP on other pages and shows the snippet in settings', async () => {
    const w = await makeWorkspace();
    const form = await new Browser().get(`/w/${w.slug}/new`);
    expect(form.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    const page = await (await w.browser.get('/settings/email')).text();
    expect(page).toContain(`/w/${w.slug}/widget.js`);
  });
});
