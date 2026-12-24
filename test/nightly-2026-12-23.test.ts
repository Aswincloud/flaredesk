import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runCron } from '../src/lib/cron';
import { negotiate, isLocale } from '../src/lib/i18n';
import { excerpt, inline } from '../src/lib/markdown';
import { splitQuoted } from '../src/lib/quotes';
import { buildReport } from '../src/lib/reports';
import { scoped } from '../src/lib/db';
import { normalizeFilter } from '../src/lib/search';
import { EMAIL_RE, htmlToText } from '../src/lib/text';
import { upsertContact } from '../src/lib/tickets';
import { Browser, makeWorkspace, type TestWorkspace } from './helpers';

// Regression tests for the nightly pass of 2026-12-23.

const deps = { env, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), origin: 'https://desk.test' };

async function count(sql: string, ...p: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...p).first<{ n: number }>())?.n ?? 0;
}

async function newTicket(w: TestWorkspace, fields: Record<string, string> = {}): Promise<number> {
  const res = await w.browser.post('/tickets/new', { email: 'nightly@example.com', subject: 'Nightly', body: 'x', priority: 'normal', ...fields });
  return Number(res.headers.get('Location')!.split('/').pop());
}

/** Fails the test when `fn` is not roughly linear: generous enough for a slow CI runner. */
function fast<T>(fn: () => T, ms = 1500): T {
  const t = performance.now();
  const r = fn();
  expect(performance.now() - t).toBeLessThan(ms);
  return r;
}

describe('input that used to be slow', () => {
  it('splits a message of many quoted lines in linear time', () => {
    const body = 'hi\n' + '>\n'.repeat(50_000) + 'tail';
    expect(fast(() => splitQuoted(body)).quoted).toBe('');
    // The fold itself is unchanged.
    expect(splitQuoted('Thanks!\n\n> earlier\n> text\n')).toEqual({ main: 'Thanks!', quoted: '> earlier\n> text' });
    expect(splitQuoted('a\n> q\nb\n> q2')).toEqual({ main: 'a\n> q\nb', quoted: '> q2' });
    expect(splitQuoted('> only quote').quoted).toBe('');
  });

  it('flattens HTML made of unclosed tags in linear time', () => {
    expect(fast(() => htmlToText('<style'.repeat(80_000))).length).toBeGreaterThanOrEqual(0);
    expect(htmlToText('<head><title>x</title></head><p>Hello</p><STYLE>p{}</style><script>alert(1)</script>there')).toBe('Hello\nthere');
    // <header> is not <head>.
    expect(htmlToText('<header>Top</header><p>Body</p></head>')).toBe('TopBody');
    expect(htmlToText('<p>kept<script>never closed')).toBe('keptnever closed');
  });

  it('decodes the entities mail clients commonly send', () => {
    expect(htmlToText('<p>It&rsquo;s 5&ndash;10&nbsp;&euro; &mdash; gr&uuml;&szlig;e, caf&eacute; &Uuml;ber &unknown;</p>')).toBe('It’s 5–10 € — grüße, café Über &unknown;');
  });

  it('refuses oversized email addresses without scanning them', () => {
    expect(fast(() => EMAIL_RE.test('a@' + '.'.repeat(200_000) + '@'))).toBe(false);
    expect(EMAIL_RE.test('a@b.co')).toBe(true);
    expect(EMAIL_RE.test(`${'a'.repeat(64)}@${'b'.repeat(185)}.com`)).toBe(true); // 254
    expect(EMAIL_RE.test(`${'a'.repeat(65)}@${'b'.repeat(185)}.com`)).toBe(false); // 255
  });

  it('keeps Markdown links linear on runs of brackets', () => {
    const line = '['.repeat(50_000);
    expect(fast(() => inline(line)).length).toBe(50_000);
    expect(fast(() => excerpt(line, 20)).length).toBeLessThanOrEqual(50_000);
    expect(inline('[docs](https://example.com/a)')).toBe('<a href="https://example.com/a" rel="noopener noreferrer nofollow">docs</a>');
    expect(excerpt('See [docs](https://example.com/a) now')).toBe('See docs now');
  });
});

describe('names that live on Object.prototype', () => {
  it('are not sort keys', async () => {
    for (const sort of ['constructor', '__proto__', 'toString']) expect(normalizeFilter({ sort }).sort).toBe('updated');
    expect(normalizeFilter({ sort: 'created' }).sort).toBe('created');
    const w = await makeWorkspace();
    expect((await w.browser.get('/tickets?sort=constructor')).status).toBe(200);
  });

  it('are not locales', () => {
    expect(isLocale('constructor')).toBe(false);
    expect(isLocale('de')).toBe(true);
    expect(negotiate('constructor, fr;q=0.5', 'de')).toBe('fr');
  });
});

describe('search without LIKE', () => {
  it('finds tickets by a long subject, by requester and by domain; wildcards are literal', async () => {
    const w = await makeWorkspace();
    const subject = 'Invoice 4411 was charged twice on the corporate card ending in 1234 (100%_sure)';
    const n = await newTicket(w, { subject, email: 'Long.Search@Example-Customer.test' });
    const other = await newTicket(w, { subject: 'Something else entirely', email: 'someone@elsewhere.test' });
    const list = async (q: string) => await (await w.browser.get('/tickets?status=all&q=' + encodeURIComponent(q))).text();

    const hit = await list(subject.toUpperCase());
    expect(hit).toContain(`/tickets/${n}"`);
    expect(hit).not.toContain(`/tickets/${other}"`);
    expect(await list('100%_sure')).toContain(`/tickets/${n}"`);
    // % and _ match themselves only.
    expect(await list('1%2')).not.toContain(`/tickets/${n}"`);
    expect(await list('Invoice_4411')).not.toContain(`/tickets/${n}"`);
    expect(await list('long.search@')).toContain(`/tickets/${n}"`);

    const byDomain = await list('from:example-customer.test');
    expect(byDomain).toContain(`/tickets/${n}"`);
    expect(byDomain).not.toContain(`/tickets/${other}"`);
    expect(await list('from:customer.test')).not.toContain(`/tickets/${n}"`);
  });

  it('finds contacts and audit entries', async () => {
    const w = await makeWorkspace();
    await newTicket(w, { email: 'needle.person@haystack.test', name: 'Needle Person' });
    const page = await (await w.browser.get('/contacts?q=' + encodeURIComponent('NEEDLE.person@haystack'))).text();
    expect(page).toContain('needle.person@haystack.test');
    expect(await (await w.browser.get('/contacts?q=n%25edle')).text()).not.toContain('needle.person@haystack.test');
    expect((await w.browser.get('/settings/audit?q=' + 'x'.repeat(50))).status).toBe(200);
  });
});

describe('limiter keys and stored fields are bounded', () => {
  it('login refuses an oversized email before it becomes a limiter row', async () => {
    const b = new Browser();
    const email = `${'x'.repeat(5000)}@example.com`;
    const res = await b.post('/login', { email, password: 'whatever it is' });
    expect(res.status).toBe(401);
    expect(await count("SELECT COUNT(*) AS n FROM rate_limits WHERE key LIKE 'login-acct:xxxxxxxxxx%'")).toBe(0);
  });

  it('a spent IP bucket stops per-account rows', async () => {
    const b = new Browser();
    for (let i = 0; i < 20; i++) await b.post('/login', { email: `spray${i}-${b.ip}@example.com`, password: 'nope nope nope' });
    const res = await b.post('/login', { email: `late-${b.ip}@example.com`, password: 'nope nope nope' });
    expect(res.status).toBe(429);
    expect(await count('SELECT COUNT(*) AS n FROM rate_limits WHERE key = ?1', `login-acct:late-${b.ip}@example.com`)).toBe(0);
  });

  it('the web form refuses an oversized email and caps the name', async () => {
    const w = await makeWorkspace();
    const b = new Browser();
    const long = await b.post(`/w/${w.slug}/new`, { name: 'A', email: `${'y'.repeat(400)}@example.com`, subject: 'Hi', body: 'x' });
    expect(long.status).toBe(400);
    const ok = await b.post(`/w/${w.slug}/new`, { name: 'N'.repeat(5000), email: 'capped@example.com', subject: 'Hi', body: 'x' });
    expect(ok.status).toBe(200);
    expect(await count('SELECT MAX(LENGTH(actor_name)) AS n FROM audit_log WHERE workspace_id = ?1', w.workspaceId)).toBeLessThanOrEqual(200);
    expect(await count('SELECT MAX(LENGTH(name)) AS n FROM contacts WHERE workspace_id = ?1', w.workspaceId)).toBeLessThanOrEqual(200);
  });
});

describe('malformed form bodies', () => {
  it('are a 400, not a crash', async () => {
    const b = new Browser();
    await b.get('/login');
    const noHeader = await b.fetch('/login', { method: 'POST', headers: { 'Content-Type': 'multipart/form-data' }, body: 'garbage' });
    expect(noHeader.status).toBe(400);
    const withHeader = await b.fetch('/login', { method: 'POST', headers: { 'Content-Type': 'multipart/form-data', 'X-CSRF-Token': b.csrf }, body: 'garbage' });
    expect(withHeader.status).toBe(400);
  });
});

describe('contact export', () => {
  it('lists only files attached to public messages', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w, { email: 'export@example.com' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'for you', kind: 'reply', files: new File(['a'], 'public-answer.txt', { type: 'text/plain' }) });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'between us', kind: 'note', files: new File(['b'], 'internal-notes.txt', { type: 'text/plain' }) });
    const contact = await env.DB.prepare("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'export@example.com'").bind(w.workspaceId).first<{ id: string }>();
    const body = await (await w.browser.get(`/contacts/${contact!.id}/export`)).text();
    expect(body).toContain('public-answer.txt');
    expect(body).not.toContain('internal-notes.txt');
  });
});

describe('contact export (batched)', () => {
  it('keeps the messages, files and rating of each ticket apart', async () => {
    const w = await makeWorkspace();
    const first = await newTicket(w, { email: 'bundle@example.com', subject: 'First', body: 'first body' });
    const second = await newTicket(w, { email: 'bundle@example.com', subject: 'Second', body: 'second body' });
    await newTicket(w, { email: 'stranger@example.com', subject: 'Not theirs', body: 'stranger body' });
    await w.browser.post(`/tickets/${second}/messages`, { body: 'answer two', kind: 'reply', files: new File(['a'], 'two.txt', { type: 'text/plain' }) });
    await w.browser.post(`/tickets/${second}/messages`, { body: 'hidden', kind: 'note' });
    const t2 = await env.DB.prepare('SELECT id, contact_id FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, second).first<{ id: string; contact_id: string }>();
    await env.DB.prepare("INSERT INTO csat_ratings (id, workspace_id, ticket_id, token_hash, rating, comment, created_at, rated_at) VALUES (?1, ?2, ?3, ?1, 'good', 'thanks', 1, 2)")
      .bind(`csat-${w.slug}`, w.workspaceId, t2!.id)
      .run();

    const doc = (await (await w.browser.get(`/contacts/${t2!.contact_id}/export`)).json()) as {
      tickets: { number: number; messages: { body: string }[]; attachments: { filename: string }[]; satisfaction: { rating: string; comment: string } | null }[];
    };
    expect(doc.tickets.map((t) => t.number)).toEqual([first, second]);
    expect(doc.tickets[0]!.messages.map((m) => m.body)).toEqual(['first body']);
    expect(doc.tickets[0]!.attachments).toEqual([]);
    expect(doc.tickets[0]!.satisfaction).toBeNull();
    expect(doc.tickets[1]!.messages.map((m) => m.body)).toEqual(['second body', 'answer two']);
    expect(doc.tickets[1]!.attachments).toEqual([{ filename: 'two.txt', content_type: 'text/plain', size: 1 }]);
    expect(doc.tickets[1]!.satisfaction).toEqual({ rating: 'good', comment: 'thanks' });
    expect(JSON.stringify(doc)).not.toContain('stranger body');
  });
});

describe('contacts created at the same moment', () => {
  it('share one row instead of failing', async () => {
    const w = await makeWorkspace();
    const ws = scoped(env.DB, w.workspaceId);
    const rows = await Promise.all([1, 2, 3, 4].map(() => upsertContact(ws, { email: 'race@example.com', name: 'Race' })));
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1 AND email = 'race@example.com'", w.workspaceId)).toBe(1);
  });
});

describe('snooze wake-up', () => {
  it('fires once for a ticket that is already open', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    // What a customer reply racing the Snooze button leaves behind.
    const until = Date.now() - 1000;
    await env.DB.prepare("UPDATE tickets SET status = 'open', snoozed_until = ?3 WHERE workspace_id = ?1 AND number = ?2").bind(w.workspaceId, n, until).run();
    const notes = () => count("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND body_text LIKE 'Snooze ended%'", w.workspaceId);
    await runCron(deps, Date.now());
    await runCron(deps, Date.now() + 5 * 60_000);
    expect(await notes()).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND number = ?2 AND snoozed_until IS NULL', w.workspaceId, n)).toBe(1);
  });
});

describe('reports', () => {
  it('chart buckets cover the whole window, so they add up to the total', async () => {
    const w = await makeWorkspace();
    const n = await newTicket(w);
    const at = Date.UTC(2026, 11, 23, 12);
    await env.DB.prepare('UPDATE tickets SET created_at = ?3 WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n, Date.UTC(2026, 11, 16, 18)).run();
    const r = await buildReport(scoped(env.DB, w.workspaceId), 7, at);
    expect(r.byDay[0]!.day).toBe('2026-12-16');
    expect(r.byDay.reduce((sum, d) => sum + d.created, 0)).toBe(r.created);
    expect(r.created).toBe(1);
  });
});

describe('pages opened by a secret link', () => {
  it('are kept out of caches and search indexes', async () => {
    const b = new Browser();
    for (const path of ['/csat/nope', '/invite/nope', '/reset/nope']) {
      const res = await b.get(path);
      expect(res.headers.get('X-Robots-Tag'), path).toBe('noindex, nofollow');
      expect(res.headers.get('Cache-Control'), path).toBe('private, no-store');
    }
  });
});
