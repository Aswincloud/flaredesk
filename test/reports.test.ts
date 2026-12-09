import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { csvCell, fmtDuration, heatmap, summarise, trend } from '../src/lib/reports';
import { makeWorkspace } from './helpers';

describe('report helpers', () => {
  it('summarises durations with a median', () => {
    expect(summarise([])).toEqual({ count: 0, medianMin: null, avgMin: null });
    expect(summarise([10, 1, 4])).toEqual({ count: 3, medianMin: 4, avgMin: 5 });
    expect(summarise([1, 2, 3, 10]).medianMin).toBe(3); // (2+3)/2 rounded
    expect(fmtDuration(45)).toBe('45m');
    expect(fmtDuration(90)).toBe('1.5h');
    expect(fmtDuration(3 * 1440)).toBe('3d');
  });

  it('buckets arrivals by local weekday and hour', () => {
    // Monday 2026-01-05 23:30 UTC is Tuesday 00:30 in Berlin.
    const t = Date.UTC(2026, 0, 5, 23, 30);
    expect(heatmap([t], 'UTC')[1]![23]).toBe(1);
    const berlin = heatmap([t, t], 'Europe/Berlin');
    expect(berlin[2]![0]).toBe(2);
    expect(berlin.flat().reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('neutralises spreadsheet formulas in CSV cells', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('-1')).toBe(`"'-1"`);
    expect(csvCell('plain')).toBe('"plain"');
    expect(csvCell(null)).toBe('""');
  });
});

describe('reports page', () => {
  it('shows volume, response times, SLA and per-agent numbers for this workspace only', async () => {
    const w = await makeWorkspace();
    const other = await makeWorkspace();
    for (const subject of ['One', 'Two', '=cmd|calc']) {
      await w.browser.post('/tickets/new', { email: 'r@example.com', subject, body: 'x', priority: 'normal', tags: 'billing', assignee: w.userId });
    }
    await other.browser.post('/tickets/new', { email: 'r@example.com', subject: 'Other ws', body: 'x', priority: 'normal', tags: 'secret-tag' });
    await w.browser.post('/tickets/1/messages', { body: 'On it', kind: 'reply', status: 'solved' });

    const res = await w.browser.get('/reports?days=7');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Tickets created per day');
    expect(html).toContain('When tickets arrive');
    expect(html).toMatch(/Created<\/div><div class="stat-value">3</);
    expect(html).toMatch(/Solved<\/div><div class="stat-value">1</);
    expect(html).toMatch(/SLA met<\/div><div class="stat-value">100%</);
    expect(html).toContain('billing');
    expect(html).not.toContain('secret-tag');
    expect(html).not.toContain('style=');

    const csv = await w.browser.get('/reports/tickets.csv?days=30');
    expect(csv.headers.get('Content-Type')).toContain('text/csv');
    expect(csv.headers.get('Content-Disposition')).toContain('attachment');
    const text = await csv.text();
    const lines = text.trim().split('\r\n');
    expect(lines[0]).toContain('first_response_minutes');
    expect(lines[0]).toContain(',group,');
    expect(lines).toHaveLength(4);
    expect(text).toContain(`"'=cmd|calc"`);
    expect(text).not.toContain('Other ws');
  });

  it('adds one CSV column per custom field', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/fields', { label: 'Order number', type: 'text' });
    const f = (await env.DB.prepare("SELECT id FROM custom_fields WHERE workspace_id = ?1").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post('/tickets/new', { email: 'o@example.com', subject: 'With order', body: 'x', priority: 'normal', [`field_${f}`]: 'A-77' });
    await w.browser.post('/tickets/new', { email: 'o@example.com', subject: 'Without', body: 'x', priority: 'normal' });
    const lines = (await (await w.browser.get('/reports/tickets.csv?days=7')).text()).trim().split('\r\n');
    expect(lines[0]!.endsWith(',field_order_number')).toBe(true);
    expect(lines[1]!.endsWith(',"A-77"')).toBe(true);
    expect(lines[2]!.endsWith(',""')).toBe(true);
  });

  it('filters reports by group', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/settings/groups', { name: 'Billing' });
    const g = (await env.DB.prepare("SELECT id FROM groups WHERE workspace_id = ?1 AND name = 'Billing'").bind(w.workspaceId).first<{ id: string }>())!.id;
    await w.browser.post('/tickets/new', { email: 'g@example.com', subject: 'In group', body: 'x', priority: 'normal', group: g });
    await w.browser.post('/tickets/new', { email: 'g@example.com', subject: 'No group', body: 'x', priority: 'normal', group: '' });
    expect(await (await w.browser.get('/reports?days=7')).text()).toMatch(/Created<\/div><div class="stat-value">2</);
    const filtered = await (await w.browser.get(`/reports?days=7&group=${g}`)).text();
    expect(filtered).toMatch(/Created<\/div><div class="stat-value">1</);
    expect(filtered).toContain('data-autosubmit');
    // Unknown group ids are ignored (no cross-workspace filtering).
    expect(await (await w.browser.get('/reports?days=7&group=00000000-0000-0000-0000-000000000000')).text()).toMatch(/Created<\/div><div class="stat-value">2</);
  });

  it('requires login', async () => {
    const { Browser } = await import('./helpers');
    expect((await new Browser().get('/reports')).status).toBe(303);
    expect((await new Browser().get('/reports/tickets.csv')).status).toBe(303);
    expect(env).toBeTruthy();
  });
});

describe('period comparison', () => {
  it('computes trends and shows them on the tiles', async () => {
    expect(trend(12, 10)).toEqual({ text: '+20%', dir: 'up' });
    expect(trend(5, 10)).toEqual({ text: '−50%', dir: 'down' });
    expect(trend(3, 0)).toBeNull();
    expect(trend(null, 4)).toBeNull();
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'a@example.com', subject: 'Now', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'b@example.com', subject: 'Now 2', body: 'x', priority: 'normal' });
    await w.browser.post('/tickets/new', { email: 'c@example.com', subject: 'Before', body: 'x', priority: 'normal' });
    // Move one ticket into the previous 7-day window.
    await env.DB.prepare("UPDATE tickets SET created_at = ?2 WHERE workspace_id = ?1 AND subject = 'Before'").bind(w.workspaceId, Date.now() - 10 * 86_400_000).run();
    const page = await (await w.browser.get('/reports?days=7')).text();
    expect(page).toContain('+100%');
    expect(page).toContain('vs previous period');
  });
});

describe('top organizations', () => {
  it('ranks customer organizations by tickets in the period', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/contacts/orgs', { name: 'Busy Corp', domain: 'busy.test' });
    await w.browser.post('/contacts/orgs', { name: 'Quiet Ltd', domain: 'quiet.test' });
    for (const e of ['a@busy.test', 'b@busy.test', 'c@quiet.test']) await w.browser.post('/tickets/new', { email: e, subject: 'Hi ' + e, body: 'x', priority: 'normal' });
    const page = await (await w.browser.get('/reports')).text();
    const section = page.slice(page.indexOf('Top organizations'));
    expect(section.indexOf('Busy Corp')).toBeGreaterThan(0);
    expect(section.indexOf('Busy Corp')).toBeLessThan(section.indexOf('Quiet Ltd'));
  });
});
