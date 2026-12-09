import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { inviteAgent, makeWorkspace, type TestWorkspace } from './helpers';

async function upload(b: TestWorkspace['browser'], csv: string) {
  const fd = new FormData();
  fd.set('_csrf', b.csrf);
  fd.set('file', new File([csv], 'contacts.csv', { type: 'text/csv' }));
  return b.fetch('/contacts/import', { method: 'POST', body: fd });
}

describe('contact CSV import', () => {
  it('creates contacts and organizations, fills blanks on existing ones', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/contacts/orgs', { name: 'Acme', domain: 'acme.test' });
    await w.browser.post('/tickets/new', { email: 'known@example.com', subject: 'x', body: 'x', priority: 'normal' });
    const csv =
      'E-mail,Full Name,Phone,Company\n' +
      'amy@acme.test,Amy,,\n' +
      'bo@initech.test,Bo,+1 555,Initech\n' +
      'known@example.com,Known Person,123,\n' +
      'not-an-email,Nope,,\n' +
      'bo@initech.test,Bo B,,Initech\n';
    const res = await upload(w.browser, csv);
    expect(res.status).toBe(303);
    const page = await (await w.browser.get(res.headers.get('Location')!)).text();
    expect(page).toContain('Imported 2 new and updated 1 existing contacts, created 1 organizations (1 rows skipped');

    const rows = await env.DB.prepare(
      `SELECT c.email, c.name, c.phone, o.name AS org FROM contacts c LEFT JOIN organizations o ON o.workspace_id = c.workspace_id AND o.id = c.organization_id
       WHERE c.workspace_id = ?1 ORDER BY c.email`,
    )
      .bind(w.workspaceId)
      .all();
    expect(rows.results).toEqual([
      { email: 'amy@acme.test', name: 'Amy', phone: null, org: 'Acme' },
      { email: 'bo@initech.test', name: 'Bo B', phone: null, org: 'Initech' },
      { email: 'known@example.com', name: 'Known Person', phone: '123', org: null },
    ]);
  });

  it('rejects files without an email column and is admin-only', async () => {
    const w = await makeWorkspace();
    expect((await upload(w.browser, 'name\nAmy')).status).toBe(400);
    const agent = await inviteAgent(w, `ag-${crypto.randomUUID().slice(0, 8)}@example.com`);
    expect((await upload(agent, 'email\nx@example.com')).status).toBe(403);
    expect(await (await agent.get('/contacts')).text()).not.toContain('Import contacts from CSV');
  });
});
