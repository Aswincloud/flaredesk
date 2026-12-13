import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

/**
 * Finds form controls a screen reader can't name: inputs, selects and
 * textareas that are neither inside a <label>, nor referenced by
 * <label for>, nor carry aria-label/aria-labelledby/title. Hidden inputs and
 * buttons are exempt. Also flags <img> without alt and pages without <h1>.
 */
async function audit(html: string): Promise<string[]> {
  const problems: string[] = [];
  const labelFor = new Set<string>();
  let labelDepth = 0;
  let h1 = 0;
  const controls: { id: string | null; named: boolean; inLabel: boolean; desc: string }[] = [];
  const rewriter = new HTMLRewriter()
    .on('label', {
      element(el) {
        const f = el.getAttribute('for');
        if (f) labelFor.add(f);
        labelDepth++;
        el.onEndTag(() => {
          labelDepth--;
        });
      },
    })
    .on('h1', {
      element() {
        h1++;
      },
    })
    .on('img', {
      element(el) {
        if (el.getAttribute('alt') === null) problems.push(`img without alt: ${el.getAttribute('src')}`);
      },
    })
    .on('input, select, textarea', {
      element(el) {
        const type = (el.getAttribute('type') ?? '').toLowerCase();
        if (type === 'hidden' || type === 'submit' || type === 'button') return;
        if (el.hasAttribute('aria-hidden') || el.getAttribute('tabindex') === '-1') return; // honeypot
        controls.push({
          id: el.getAttribute('id'),
          named: el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') || el.hasAttribute('title'),
          inLabel: labelDepth > 0,
          desc: `<${el.tagName} name="${el.getAttribute('name') ?? ''}" id="${el.getAttribute('id') ?? ''}">`,
        });
      },
    });
  await rewriter.transform(new Response(html)).text();
  for (const c of controls) if (!c.inLabel && !c.named && !(c.id && labelFor.has(c.id))) problems.push(`unlabelled ${c.desc}`);
  if (h1 === 0) problems.push('no <h1>');
  return problems;
}

describe('accessibility', () => {
  it('the audit itself catches problems', async () => {
    expect(await audit('<h1>x</h1><input name="q"><img src="a.png">')).toEqual(['img without alt: a.png', 'unlabelled <input name="q" id="">']);
    expect(await audit('<h1>x</h1><label for="q">Q</label><input id="q"><label>A <select name="a"></select></label><input type="hidden" name="h">')).toEqual([]);
    expect(await audit('<p>no heading</p>')).toEqual(['no <h1>']);
  });

  it('labels every form control on the main pages', async () => {
    const w = await makeWorkspace();
    const t = await w.browser.post('/tickets/new', { email: 'a11y@example.com', subject: 'A11y', body: 'x', priority: 'normal' });
    const n = t.headers.get('Location')!.split('/').pop();
    await w.browser.post('/settings/fields', { label: 'Plan', type: 'select', options: 'Free, Pro', public: '1' });
    const agentPages = [
      '/tickets',
      '/tickets/board',
      `/tickets/${n}`,
      '/tickets/new',
      '/reports',
      '/kb',
      '/kb/new',
      '/contacts',
      '/contacts/orgs',
      '/notifications',
      '/overview',
      '/account',
      '/settings',
      '/settings/start',
      '/settings/team',
      '/settings/groups',
      '/settings/sla',
      '/settings/macros',
      '/settings/rules',
      '/settings/fields',
      '/settings/email',
      '/settings/api-keys',
      '/settings/mcp',
      '/settings/webhooks',
      '/settings/outbox',
      '/settings/blocked',
      '/settings/audit',
      '/settings/data',
    ];
    const anon = new Browser();
    const publicPages = ['/login', '/forgot', `/w/${w.slug}/new`, `/w/${w.slug}/portal`, `/w/${w.slug}/kb`];
    const failures: string[] = [];
    for (const p of agentPages) {
      const res = await w.browser.get(p);
      expect(res.status, p).toBe(200);
      for (const problem of await audit(await res.text())) failures.push(`${p}: ${problem}`);
    }
    for (const p of publicPages) {
      const res = await anon.get(p);
      expect(res.status, p).toBe(200);
      for (const problem of await audit(await res.text())) failures.push(`${p}: ${problem}`);
    }
    expect(failures).toEqual([]);
  });

  it('uses no inline event handlers or scripts (the CSP would block them)', async () => {
    const w = await makeWorkspace();
    const bad: string[] = [];
    for (const p of ['/tickets', '/tickets/new', '/reports', '/settings', '/settings/rules', '/account', '/kb', '/contacts', `/w/${w.slug}/new`]) {
      const html = await (await w.browser.get(p)).text();
      if (/\son[a-z]+=/i.test(html)) bad.push(`${p}: inline handler`);
      if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) bad.push(`${p}: inline script`);
      if (/\sstyle="/i.test(html)) bad.push(`${p}: inline style`);
    }
    expect(bad).toEqual([]);
  });
});
