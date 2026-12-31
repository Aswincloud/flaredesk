import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { LOCALES, negotiate, t } from '../src/lib/i18n';
import { Browser, makeWorkspace } from './helpers';

describe('i18n', () => {
  it('interpolates, falls back to English and leaves unknown placeholders visible', () => {
    expect(t('en', 'webform.title', { workspace: 'Acme' })).toBe('Contact Acme');
    expect(t('xx', 'webform.title', { workspace: 'Acme' })).toBe('Contact Acme');
    expect(t(null, 'portal.title')).toBe('Your requests at {workspace}');
    LOCALES['test'] = { label: 'Test', messages: { 'webform.submit': 'Senden' } };
    try {
      expect(t('test', 'webform.submit')).toBe('Senden');
      expect(t('test', 'webform.intro')).toBe(t('en', 'webform.intro'));
    } finally {
      delete LOCALES['test'];
    }
  });

  it("speaks the visitor's language when we have it", async () => {
    expect(negotiate('de-AT,de;q=0.9,en;q=0.5', 'en')).toBe('de');
    expect(negotiate('ja,zh;q=0.8', 'fr')).toBe('fr');
    expect(negotiate('en;q=0.2,es;q=0.9', 'de')).toBe('es');
    expect(negotiate(null, 'en')).toBe('en');
    expect(negotiate('it-IT,it;q=0.9,en;q=0.5', 'en')).toBe('it');
    const w = await makeWorkspace();
    const res = await new Browser().fetch(`/w/${w.slug}/new`, { headers: { 'Accept-Language': 'fr-FR,fr;q=0.9' } });
    const html = await res.text();
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain('Comment pouvons-nous vous aider ?');
  });

  it('uses the workspace acknowledgement text when set', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings', {
      name: 'Acme',
      slug: w.slug,
      auto_close_days: '4',
      auto_ack: '1',
      ack_template: 'Hey {{requester.first_name}}! #{{ticket.number}} is in our queue at {{workspace.name}}. {{nope}}',
    });
    const anon = new Browser();
    await anon.get(`/w/${w.slug}/new`);
    await anon.post(`/w/${w.slug}/new`, { name: 'Lee Customer', email: 'lee@example.com', subject: 'Hi', body: 'x' });
    const ack = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'lee@example.com'").bind(w.workspaceId).first<{ body_text: string }>();
    expect(ack!.body_text).toMatch(/^Hey Lee! #1 is in our queue at Acme\. \{\{nope\}\}/);
    expect(ack!.body_text).toContain('/p/');
    expect(await (await w.browser.get('/settings')).text()).toContain('Hey {{requester.first_name}}!');
  });

  it('ships complete translations', () => {
    const en = LOCALES['en']!.messages as Record<string, string>;
    const keys = Object.keys(en);
    for (const [code, l] of Object.entries(LOCALES)) {
      const msgs = l.messages as Record<string, string>;
      expect(Object.keys(msgs).sort(), code).toEqual([...keys].sort());
      // Placeholders must survive translation.
      for (const k of keys) {
        const want = (en[k]!.match(/\{\w+\}/g) ?? []).sort();
        const got = (msgs[k]!.match(/\{\w+\}/g) ?? []).sort();
        expect(got, `${code} ${k}`).toEqual(want);
      }
    }
  });

  it('sends customer emails and pages in the workspace language', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings', { name: 'Acme', slug: w.slug, auto_close_days: '4', auto_ack: '1', locale: 'de' });
    const anon = new Browser();
    const form = await (await anon.get(`/w/${w.slug}/new`)).text();
    expect(form).toContain('<html lang="de">');
    expect(form).toContain('Wie können wir helfen?');
    await anon.post(`/w/${w.slug}/new`, { name: 'Jan', email: 'jan@example.com', subject: 'Hilfe', body: 'Bitte' });
    const ack = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'jan@example.com'").bind(w.workspaceId).first<{ body_text: string }>();
    expect(ack!.body_text).toContain('Hallo Jan,');
    expect(ack!.body_text).toContain('danke für Ihre Nachricht an Acme');
  });

  it('serves customer pages from the dictionary with the workspace language', async () => {
    const w = await makeWorkspace();
    const html = await (await new Browser().get(`/w/${w.slug}/new`)).text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain(t('en', 'webform.intro'));
    expect(html).toContain(t('en', 'footer.powered'));
    // Unknown locales are ignored on save.
    await w.browser.post('/settings', { name: 'X', slug: w.slug, auto_close_days: '4', locale: 'klingon' });
    expect(await (await new Browser().get(`/w/${w.slug}/new`)).text()).toContain('<html lang="en">');
  });
  it('reports form problems on customer pages in the visitor language', async () => {
    const w = await makeWorkspace();
    const visitor = new Browser();
    const fr = { 'Accept-Language': 'fr' };
    await visitor.get(`/w/${w.slug}/new`);
    const post = (path: string, fields: Record<string, string>) => {
      const fd = new FormData();
      fd.set('_csrf', visitor.csrf);
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      return visitor.fetch(path, { method: 'POST', body: fd, headers: fr });
    };
    const bad = await post(`/w/${w.slug}/new`, { email: 'not-an-address', subject: 's', body: 'b' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain(t('fr', 'error.email'));
    expect(await (await post(`/w/${w.slug}/portal`, { email: 'nope' })).text()).toContain(t('fr', 'error.email'));

    const done = await (await post(`/w/${w.slug}/new`, { email: 'claire@example.com', subject: 'Bonjour', body: 'Une question' })).text();
    const link = /https:\/\/desk\.test(\/p\/[A-Za-z0-9_-]+)/.exec(done)![1]!;
    const ticket = (await visitor.fetch(link, { headers: fr })).headers.get('Location')!;
    const empty = await post(`${ticket}/reply`, { body: '   ' });
    expect(empty.status).toBe(400);
    expect(await empty.text()).toContain(t('fr', 'error.reply_empty'));
    expect((await post(`${ticket}/reply`, { body: 'Merci' })).status).toBe(303);
    expect(await (await visitor.fetch(`${ticket}?sent=1`, { headers: fr })).text()).toContain(t('fr', 'portal.reply_sent'));
  });
});
