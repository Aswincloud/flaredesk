import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { isOpenAt, nextOpening, type Schedule } from '../src/lib/hours';
import { Browser, makeWorkspace } from './helpers';

const weekdays: Schedule = { tz: 'UTC', days: { 1: [540, 1020], 2: [540, 1020], 3: [540, 1020], 4: [540, 1020], 5: [540, 1020] } };

describe('out-of-hours acknowledgement', () => {
  it('knows when the schedule is open and when it opens next', () => {
    const fri18 = Date.parse('2026-12-11T18:00:00Z'); // Friday evening
    expect(isOpenAt(fri18, weekdays)).toBe(false);
    expect(nextOpening(fri18, weekdays)).toBe('Monday 09:00');
    const tue10 = Date.parse('2026-12-08T10:30:00Z');
    expect(isOpenAt(tue10, weekdays)).toBe(true);
    expect(isOpenAt(tue10, { ...weekdays, holidays: ['2026-12-08'] })).toBe(false);
    expect(nextOpening(Date.parse('2026-12-08T07:00:00Z'), weekdays)).toBe('Tuesday 09:00');
  });

  it('sends the closed text outside hours and the normal one inside', async () => {
    const w = await makeWorkspace();
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const allWeek = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, [540, 1020]]));
    const closed = JSON.stringify({ tz: 'UTC', days: allWeek, holidays: [today, tomorrow] });
    await env.DB.prepare("UPDATE workspaces SET business_hours = ?2, ack_closed_template = ?3, auto_ack = 1 WHERE id = ?1")
      .bind(w.workspaceId, closed, 'We are closed until {{business.opens}}. Ticket #{{ticket.number}}.')
      .run();
    await new Browser().post(`/w/${w.slug}/new`, { email: 'night@example.com', subject: 'Late', body: 'hello?' });
    const mail = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'night@example.com'").bind(w.workspaceId).first<{ body_text: string }>();
    expect(mail!.body_text).toMatch(/We are closed until \w+day 09:00\. Ticket #1\./);

    const open = JSON.stringify({ tz: 'UTC', days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, [0, 1440]])) });
    await env.DB.prepare('UPDATE workspaces SET business_hours = ?2 WHERE id = ?1').bind(w.workspaceId, open).run();
    await new Browser().post(`/w/${w.slug}/new`, { email: 'day@example.com', subject: 'Daytime', body: 'hi' });
    const day = await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = 'day@example.com'").bind(w.workspaceId).first<{ body_text: string }>();
    expect(day!.body_text).not.toContain('We are closed');
  });
});
