import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { backupWorkspace, KEEP, listBackups } from '../src/lib/backup';
import { scoped } from '../src/lib/db';
import type { WorkspaceRow } from '../src/lib/context';
import { makeWorkspace } from './helpers';

const DAY = 86400_000;

describe('daily backups', () => {
  it('writes one backup per day, keeps the newest seven and serves them to admins', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'b@example.com', subject: 'Backed up', body: 'x', priority: 'normal' });
    const ws = scoped(env.DB, w.workspaceId);
    const row = (await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1'))!;
    const start = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 9; i++) expect(await backupWorkspace(env, ws, row, start + i * DAY)).toBe(true);
    // Same day again is skipped unless forced.
    expect(await backupWorkspace(env, ws, row, start + 8 * DAY)).toBe(false);
    const list = await listBackups(env, w.workspaceId);
    expect(list.map((b) => b.day)).toHaveLength(KEEP);
    expect(list[0]!.day).toBe('2026-01-09');
    expect(list[KEEP - 1]!.day).toBe('2026-01-03');

    const page = await (await w.browser.get('/settings/data')).text();
    expect(page).toContain('2026-01-09');
    const file = await w.browser.get('/settings/data/backups/2026-01-09');
    expect(file.headers.get('Content-Disposition')).toContain('attachment');
    const doc = (await file.json()) as { tickets: { subject: string }[] };
    expect(doc.tickets[0]!.subject).toBe('Backed up');

    // Another workspace can't read it, and bad names are rejected.
    const other = await makeWorkspace();
    expect((await other.browser.get('/settings/data/backups/2026-01-09')).status).toBe(404);
    expect((await w.browser.get('/settings/data/backups/..%2F..%2Fx')).status).toBe(404);

    expect((await w.browser.post('/settings/data/backups')).headers.get('Location')).toBe('/settings/data?backup=1');
  });
});
