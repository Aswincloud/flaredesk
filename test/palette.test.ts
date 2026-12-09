import { describe, expect, it } from 'vitest';
import { Browser, makeWorkspace } from './helpers';

describe('command palette', () => {
  it('finds tickets by words or number within the workspace only', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    await a.browser.post('/tickets/new', { email: 'p@example.com', subject: 'Printer on fire', body: 'x', priority: 'normal' });
    await b.browser.post('/tickets/new', { email: 'p@example.com', subject: 'Printer jam elsewhere', body: 'x', priority: 'normal' });
    const res = await a.browser.fetch('/tickets/quick?q=printer', { headers: { Accept: 'application/json' } });
    const d = await res.json<{ tickets: { number: number; subject: string; status: string }[] }>();
    expect(d.tickets.map((t) => t.subject)).toEqual(['Printer on fire']);
    const byNum = await (await a.browser.fetch('/tickets/quick?q=%231')).json<{ tickets: { subject: string }[] }>();
    expect(byNum.tickets[0]!.subject).toBe('Printer on fire');
    expect(await (await a.browser.fetch('/tickets/quick?q=')).json()).toEqual({ tickets: [] });
    expect((await new Browser().get('/tickets/quick?q=printer')).status).not.toBe(200);
    expect(await (await a.browser.get('/tickets')).text()).toContain('id="palette"');
  });
});
