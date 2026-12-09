import { describe, expect, it } from 'vitest';
import { brandCss, sniffImage, textOn } from '../src/lib/brand';
import { Browser, makeWorkspace, type TestWorkspace } from './helpers';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function saveBrand(w: TestWorkspace, fields: Record<string, string>, logo?: File) {
  const fd = new FormData();
  fd.set('_csrf', w.browser.csrf);
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  if (logo) fd.set('logo', logo);
  return w.browser.fetch('/settings/brand', { method: 'POST', body: fd });
}

describe('branding', () => {
  it('picks readable text and sniffs real image types', () => {
    expect(textOn('#ffee00')).toBe('#111111');
    expect(textOn('#123456')).toBe('#ffffff');
    expect(brandCss('#123456')).toContain('--accent: #123456');
    expect(brandCss('red;}body{display:none')).not.toContain('display');
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
  });

  it('applies colour and logo to public pages', async () => {
    const w = await makeWorkspace();
    expect((await saveBrand(w, { brand_color: 'javascript:1' })).status).toBe(400);
    expect((await saveBrand(w, { brand_color: '#123456' }, new File(['<svg/>'], 'x.png', { type: 'image/png' }))).status).toBe(400);
    expect((await saveBrand(w, { brand_color: '#123456' }, new File([PNG], 'logo.png', { type: 'image/png' }))).status).toBe(303);

    const visitor = new Browser();
    const form = await (await visitor.get(`/w/${w.slug}/new`)).text();
    const css = /href="(\/w\/[^"]+\/brand\.css\?v=\d+)"/.exec(form)![1]!;
    expect(await (await visitor.get(css)).text()).toContain('--accent: #123456');
    const logo = /src="(\/w\/[^"]+\/logo\?v=\d+)"/.exec(form)![1]!;
    const img = await visitor.get(logo);
    expect(img.headers.get('Content-Type')).toBe('image/png');
    expect(img.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(await (await visitor.get(`/w/${w.slug}/widget.js`)).text()).toContain('#123456');

    // Reset and remove.
    expect((await saveBrand(w, { reset_color: '1', remove_logo: '1' })).status).toBe(303);
    const after = await (await visitor.get(`/w/${w.slug}/new`)).text();
    expect(after).not.toContain('brand.css');
    expect(after).not.toContain('/logo?');
    expect((await visitor.get(`/w/${w.slug}/logo`)).status).toBe(404);
  });

  it('treats the untouched picker value as no branding', async () => {
    const w = await makeWorkspace();
    // The picker starts on the default accent (DEFAULT_ACCENT in src/lib/brand.ts).
    expect((await saveBrand(w, { brand_color: '#c2410c' })).status).toBe(303);
    expect(await (await new Browser().get(`/w/${w.slug}/new`)).text()).not.toContain('brand.css');
  });

  it('is admin-only', async () => {
    const w = await makeWorkspace();
    const { inviteAgent } = await import('./helpers');
    const agent = await inviteAgent(w, `a-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const res = await agent.post('/settings/brand', { brand_color: '#000000' });
    expect([302, 303, 403]).toContain(res.status);
    expect(await (await new Browser().get(`/w/${w.slug}/new`)).text()).not.toContain('brand.css');
  });
});
