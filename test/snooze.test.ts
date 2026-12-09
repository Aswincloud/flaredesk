import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound } from '../src/channels/email';
import { runCron } from '../src/lib/cron';
import { snoozeUntil } from '../src/lib/snooze';
import { makeWorkspace, type TestWorkspace } from './helpers';

const deps = { env, waitUntil: () => {}, origin: 'https://desk.test' };

async function ticket(w: TestWorkspace, email = 'snooze@example.com') {
  const res = await w.browser.post('/tickets/new', { email, subject: 'Snooze me', body: 'x', priority: 'normal' });
  return Number(res.headers.get('Location')!.split('/').pop());
}
const row = (w: TestWorkspace, n: number) =>
  env.DB.prepare('SELECT status, snoozed_until FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ status: string; snoozed_until: number | null }>();

describe('snooze', () => {
  it('computes wake-up times', () => {
    const at = Date.UTC(2026, 0, 5, 15, 30);
    expect(snoozeUntil('4h', at)).toBe(at + 4 * 3600 * 1000);
    expect(new Date(snoozeUntil('1d', at)!).toISOString()).toBe('2026-01-06T08:00:00.000Z');
    expect(new Date(snoozeUntil('1w', at)!).toISOString()).toBe('2026-01-12T08:00:00.000Z');
    expect(snoozeUntil('bogus', at)).toBeNull();
  });

  it('parks a ticket as pending and the cron reopens it when due', async () => {
    const w = await makeWorkspace();
    const n = await ticket(w);
    const res = await w.browser.post(`/tickets/${n}/snooze`, { preset: '4h' });
    expect(res.headers.get('Location')).toBe(`/tickets/${n}?snoozed=1`);
    const parked = (await row(w, n))!;
    expect(parked.status).toBe('pending');
    expect(parked.snoozed_until).toBeGreaterThan(Date.now());
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).toContain('Wake up now');

    await runCron(deps, Date.now()); // not yet due
    expect((await row(w, n))!.status).toBe('pending');
    const report = await runCron(deps, parked.snoozed_until! + 1000);
    expect(report.woken).toBeGreaterThanOrEqual(1);
    expect(await row(w, n)).toEqual({ status: 'open', snoozed_until: null });
    expect(await (await w.browser.get(`/tickets/${n}`)).text()).toContain('Snooze ended');
  });

  it('wakes early when the requester replies or an agent wakes it', async () => {
    const w = await makeWorkspace();
    const n = await ticket(w, 'early@example.com');
    await w.browser.post(`/tickets/${n}/snooze`, { preset: '1w' });
    const raw = `From: early@example.com\r\nTo: ${w.slug}@example.com\r\nSubject: Re: [#${n}] Snooze me\r\nMessage-ID: <early-${n}@example.com>\r\n\r\nAny news?\r\n`;
    await handleInbound(deps, { from: 'early@example.com', to: `${w.slug}@example.com`, raw });
    expect(await row(w, n)).toEqual({ status: 'open', snoozed_until: null });

    await w.browser.post(`/tickets/${n}/snooze`, { preset: '1d' });
    await w.browser.post(`/tickets/${n}/snooze`, { action: 'unsnooze' });
    expect((await row(w, n))!.snoozed_until).toBeNull();
    expect((await w.browser.post(`/tickets/${n}/snooze`, { preset: 'nope' })).status).toBe(400);
  });
});

describe('signatures', () => {
  it('appends the agent signature to public replies only', async () => {
    const w = await makeWorkspace();
    expect((await w.browser.post('/account', { name: 'Ada', signature: 'Ada\nAcme Support' })).status).toBe(303);
    const n = await ticket(w, 'sig@example.com');
    await w.browser.post(`/tickets/${n}/messages`, { body: 'Here you go', kind: 'reply' });
    await w.browser.post(`/tickets/${n}/messages`, { body: 'note text', kind: 'note' });
    const msgs = await env.DB.prepare('SELECT body_text, public FROM messages WHERE workspace_id = ?1 ORDER BY created_at, rowid').bind(w.workspaceId).all<{ body_text: string; public: number }>();
    expect(msgs.results.find((m) => m.public && m.body_text.startsWith('Here you go'))!.body_text).toBe('Here you go\n\nAda\nAcme Support');
    expect(msgs.results.find((m) => !m.public)!.body_text).toBe('note text');
    const mail = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'sig@example.com'").bind(w.workspaceId).first<{ body_text: string }>();
    expect(mail!.body_text).toContain('Acme Support');
  });
});
