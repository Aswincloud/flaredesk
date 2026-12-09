import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { addBusinessMinutes, hhmmToMinutes, localParts, parseSchedule, type Schedule } from '../src/lib/hours';
import { makeWorkspace } from './helpers';

const weekdays9to17: Schedule = { tz: 'UTC', days: { 1: [540, 1020], 2: [540, 1020], 3: [540, 1020], 4: [540, 1020], 5: [540, 1020] } };
const iso = (ms: number) => new Date(ms).toISOString();

describe('business hours', () => {
  it('counts only open minutes', () => {
    // Monday 10:00 + 2h = Monday 12:00
    expect(iso(addBusinessMinutes(Date.UTC(2026, 0, 5, 10), 120, weekdays9to17))).toBe('2026-01-05T12:00:00.000Z');
    // Monday 16:00 + 2h = Tuesday 10:00
    expect(iso(addBusinessMinutes(Date.UTC(2026, 0, 5, 16), 120, weekdays9to17))).toBe('2026-01-06T10:00:00.000Z');
    // Friday 20:00 + 8h = Monday 17:00
    expect(iso(addBusinessMinutes(Date.UTC(2026, 0, 9, 20), 480, weekdays9to17))).toBe('2026-01-12T17:00:00.000Z');
    // Saturday 03:00 + 1h = Monday 10:00
    expect(iso(addBusinessMinutes(Date.UTC(2026, 0, 10, 3), 60, weekdays9to17))).toBe('2026-01-12T10:00:00.000Z');
  });

  it('skips holidays', () => {
    const withHoliday: Schedule = { ...weekdays9to17, holidays: ['2026-01-06'] };
    // Monday 16:00 + 2h: Tuesday is a holiday, so Wednesday 10:00.
    expect(iso(addBusinessMinutes(Date.UTC(2026, 0, 5, 16), 120, withHoliday))).toBe('2026-01-07T10:00:00.000Z');
  });

  it('respects the time zone', () => {
    const berlin: Schedule = { tz: 'Europe/Berlin', days: weekdays9to17.days };
    expect(localParts(Date.UTC(2026, 0, 5, 8), 'Europe/Berlin')).toEqual({ weekday: 1, minute: 540 });
    // 07:00 UTC Monday is 08:00 in Berlin: opens 09:00 Berlin (08:00 UTC), +1h = 09:00 UTC.
    expect(iso(addBusinessMinutes(Date.UTC(2026, 0, 5, 7), 60, berlin))).toBe('2026-01-05T09:00:00.000Z');
  });

  it('parses and validates', () => {
    expect(parseSchedule(null)).toBeNull();
    expect(parseSchedule('{"tz":"Not/AZone","days":{"1":[540,1020]}}')).toBeNull();
    expect(parseSchedule('{"tz":"UTC","days":{}}')).toBeNull();
    expect(parseSchedule(JSON.stringify(weekdays9to17))).not.toBeNull();
    expect(hhmmToMinutes('09:30')).toBe(570);
    expect(hhmmToMinutes('25:00')).toBeNull();
  });

  it('applies business hours to new tickets via settings', async () => {
    const w = await makeWorkspace();
    const bad = await w.browser.post('/settings/sla/hours', { enabled: '1', tz: 'Mars/Base', open_1: '09:00', close_1: '17:00' });
    expect(bad.status).toBe(400);
    const inverted = await w.browser.post('/settings/sla/hours', { enabled: '1', tz: 'UTC', open_1: '17:00', close_1: '09:00' });
    expect(inverted.status).toBe(400);
    // Open only Sunday 00:00-00:01: any target lands on a Sunday.
    const ok = await w.browser.post('/settings/sla/hours', { enabled: '1', tz: 'UTC', open_0: '00:00', close_0: '00:01' });
    expect(ok.status).toBe(303);
    expect(await (await w.browser.get('/settings/sla')).text()).toContain('value="00:01"');
    await w.browser.post('/tickets/new', { email: 'bh@example.com', subject: 'BH', body: 'x', priority: 'urgent' });
    const t = await env.DB.prepare('SELECT first_response_due_at FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ first_response_due_at: number }>();
    // urgent = 60 business minutes = 60 one-minute Sundays later.
    expect(t!.first_response_due_at - Date.now()).toBeGreaterThan(50 * 7 * 24 * 3600 * 1000);
    expect(new Date(t!.first_response_due_at).getUTCDay()).toBe(0);

    await w.browser.post('/settings/sla/hours', {});
    const ws = await env.DB.prepare('SELECT business_hours FROM workspaces WHERE id = ?1').bind(w.workspaceId).first<{ business_hours: string | null }>();
    expect(ws!.business_hours).toBeNull();
  });
});
