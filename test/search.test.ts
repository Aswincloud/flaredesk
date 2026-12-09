import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ftsQuery, parseQuery } from '../src/lib/search';
import { makeWorkspace } from './helpers';

describe('search operators', () => {
  it('parses operators and keeps the rest as text', () => {
    expect(parseQuery('refund status:open tag:Billing from:@Acme.com is:unassigned weird:x')).toEqual({
      text: 'refund weird:x',
      status: 'open',
      tag: 'billing',
      from: '@acme.com',
      assignee: 'none',
    });
    expect(parseQuery('priority:nope status:all').status).toBe('all');
    expect(parseQuery('priority:nope').text).toBe('priority:nope');
  });

  it('filters the list with operators', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'a@acme.com', subject: 'Acme one', body: 'x', priority: 'high', tags: 'billing' });
    await w.browser.post('/tickets/new', { email: 'b@other.com', subject: 'Other one', body: 'x', priority: 'low' });
    const q = async (s: string) => (await (await w.browser.get(`/tickets?q=${encodeURIComponent(s)}`)).text());
    let html = await q('from:acme.com');
    expect(html).toContain('Acme one');
    expect(html).not.toContain('Other one');
    html = await q('priority:low');
    expect(html).toContain('Other one');
    expect(html).not.toContain('Acme one');
    html = await q('tag:billing is:unassigned');
    expect(html).toContain('Acme one');
    expect(html).not.toContain('Other one');
    html = await q('from:b@other.com status:all');
    expect(html).toContain('Other one');
  });
});

describe('queue counts', () => {
  it('counts mine, unassigned and overdue, and filters is:overdue', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Late one', body: 'x', priority: 'urgent', assignee: w.userId });
    await w.browser.post('/tickets/new', { email: 'b@example.com', subject: 'Fresh one', body: 'x', priority: 'low' });
    await env.DB.prepare("UPDATE tickets SET first_response_due_at = 1 WHERE workspace_id = ?1 AND subject = 'Late one'").bind(w.workspaceId).run();
    const html = await (await w.browser.get('/tickets')).text();
    expect(html).toMatch(/All active <span class="count">2<\/span>/);
    expect(html).toMatch(/Mine <span class="count">1<\/span>/);
    expect(html).toMatch(/Unassigned <span class="count">1<\/span>/);
    expect(html).toMatch(/Overdue <span class="count">1<\/span>/);
    const overdue = await (await w.browser.get('/tickets?q=is%3Aoverdue')).text();
    expect(overdue).toContain('Late one');
    expect(overdue).not.toContain('Fresh one');
  });
});

describe('full-text search', () => {
  it('builds safe FTS5 queries', () => {
    expect(ftsQuery('refund  invoice')).toBe('"refund"* "invoice"*');
    expect(ftsQuery('NEAR(a b) "x" body:y *')).toBe('"NEARa"* "b"* "x"* "bodyy"*');
    expect(ftsQuery('!!! ---')).toBe('');
  });

  it('finds tickets by words anywhere in the thread, by prefix, across word order, scoped to the workspace', async () => {
    const w = await makeWorkspace();
    const other = await makeWorkspace();
    const res = await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Question', body: 'Where is my refund for the duplicated invoices?', priority: 'normal' });
    const n = res.headers.get('Location')!.split('/').pop();
    await w.browser.post(`/tickets/${n}/messages`, { body: 'The café payment was declined', kind: 'note' });
    await other.browser.post('/tickets/new', { email: 'b@example.com', subject: 'Other', body: 'refund invoices here too', priority: 'normal' });

    const hit = async (q: string) => (await (await w.browser.get(`/tickets?status=all&q=${encodeURIComponent(q)}`)).text()).includes('>Question</a>');
    expect(await hit('invoices refund')).toBe(true); // any order
    expect(await hit('invoic')).toBe(true); // prefix
    expect(await hit('cafe declined')).toBe(true); // diacritics folded, later message
    expect(await hit('refund banana')).toBe(false); // all words required
    expect(await hit('"unbalanced (')).toBe(false); // no syntax error
    const otherList = await (await w.browser.get('/tickets?status=all&q=refund')).text();
    expect(otherList).not.toContain('>Other</a>');

    // Index follows deletions.
    const id = (await env.DB.prepare("SELECT id FROM messages WHERE workspace_id = ?1 AND body_text LIKE 'The caf%'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await env.DB.prepare('DELETE FROM messages WHERE id = ?1').bind(id).run();
    expect(await hit('declined')).toBe(false);
  });
});
