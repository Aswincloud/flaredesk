import { importContacts, MAX_CONTACT_ROWS } from '../lib/contactimport';
import { Hono } from 'hono';
import { containsSql } from '../lib/search';
import { auditStmt } from '../lib/audit';
import { agentActor, depsFrom, isAdmin, type AuthInfo, type HonoEnv } from '../lib/context';
import type { Scoped } from '../lib/db';
import { str } from '../lib/http';
import { normEmail, textToHtml } from '../lib/text';
import { requireAgent } from '../lib/session';
import { createOrg, normDomain, type OrgRow } from '../lib/orgs';
import { deleteTickets, ORG_SLA_PERCENTS, type ContactRow, type TicketRow } from '../lib/tickets';
import { Csrf, Flash, Layout, Time } from '../views/layout';
import { StatusBadge } from '../views/tickets';

// Requester directory, plus the two GDPR duties: give a person their data
// (export) and erase it (delete the contact with all their tickets).

export const contacts = new Hono<HonoEnv>();
contacts.use('/contacts', requireAgent);
contacts.use('/contacts/*', requireAgent);

const PAGE = 50;

interface ContactListRow extends ContactRow {
  tickets: number;
  last_at: number | null;
  org_id: string | null;
  org_name: string | null;
}

function ContactsPage({ auth, csrf, rows, q, page, hasMore, notice, error }: { auth: AuthInfo; csrf: string; rows: ContactListRow[]; q: string; page: number; hasMore: boolean; notice?: string | undefined; error?: string | undefined }) {
  const link = (p: number) => `/contacts?${new URLSearchParams({ ...(q ? { q } : {}), ...(p > 1 ? { page: String(p) } : {}) })}`;
  return (
    <Layout title="Contacts" csrf={csrf} auth={auth} nav="contacts" notice={notice}>
      <div class="page-head">
        <h1>Contacts</h1>
        <a href="/contacts/orgs">Organizations</a>
      </div>
      {error ? (
        <p class="flash error" role="alert">
          {error}
        </p>
      ) : null}
      <form method="get" action="/contacts" class="filters" role="search">
        <label class="grow">
          <span class="sr-only">Search contacts</span>
          <input type="search" name="q" value={q} placeholder="Search name, email or phone" />
        </label>
        <button type="submit" class="secondary">
          Search
        </button>
      </form>
      {rows.length ? (
        <table class="list">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th class="hide-sm">Organization</th>
              <th>Tickets</th>
              <th class="hide-sm">Last ticket</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr>
                <td>
                  <a href={`/contacts/${r.id}`}>{r.name || '—'}</a>
                </td>
                <td>{r.email ?? '—'}</td>
                <td class="hide-sm">{r.org_id ? <a href={`/contacts/orgs/${r.org_id}`}>{r.org_name}</a> : <span class="muted">—</span>}</td>
                <td>{r.tickets}</td>
                <td class="hide-sm muted">{r.last_at ? <Time ms={r.last_at} /> : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div class="empty">{q ? 'No contacts match.' : 'No contacts yet. Requesters appear here when they open a ticket.'}</div>
      )}
      <nav class="pager" aria-label="Pagination">
        {page > 1 ? <a href={link(page - 1)}>← Previous</a> : <span />}
        <span class="muted">Page {page}</span>
        {hasMore ? <a href={link(page + 1)}>Next →</a> : <span />}
      </nav>
      {isAdmin(auth.role) ? (
        <details class="card">
          <summary>Import contacts from CSV</summary>
          <form method="post" action="/contacts/import" enctype="multipart/form-data" class="stack">
            <Csrf token={csrf} />
            <p class="help">
              Columns: <code>email</code> (required), <code>name</code>, <code>phone</code>, <code>organization</code> (or <code>company</code>). Up to {MAX_CONTACT_ROWS} rows. Existing
              contacts only get blanks filled in; unknown organizations are created.
            </p>
            <label>
              CSV file <input type="file" name="file" accept=".csv,text/csv" required />
            </label>
            <div>
              <button type="submit">Import</button>
            </div>
          </form>
        </details>
      ) : null}
    </Layout>
  );
}

contacts.get('/contacts', async (c) => {
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const page = Math.min(Math.max(parseInt(c.req.query('page') ?? '1', 10) || 1, 1), 500);
  const where = q ? `AND (${containsSql('c.name', '?2')} OR ${containsSql('c.email', '?2')} OR ${containsSql('c.phone', '?2')})` : "AND ?2 = ''";
  const rows = await c.get('ws').all<ContactListRow>(
    `SELECT c.*, (SELECT COUNT(*) FROM tickets t WHERE t.workspace_id = c.workspace_id AND t.contact_id = c.id) AS tickets,
       (SELECT MAX(created_at) FROM tickets t WHERE t.workspace_id = c.workspace_id AND t.contact_id = c.id) AS last_at,
       o.id AS org_id, o.name AS org_name
     FROM contacts c LEFT JOIN organizations o ON o.workspace_id = c.workspace_id AND o.id = c.organization_id
     WHERE c.workspace_id = ?1 ${where}
     ORDER BY last_at DESC NULLS LAST, c.created_at DESC LIMIT ?3 OFFSET ?4`,
    q,
    PAGE + 1,
    (page - 1) * PAGE,
  );
  const imp = /^(\d+)-(\d+)-(\d+)-(\d+)$/.exec(c.req.query('imported') ?? '');
  const notice = c.req.query('erased')
    ? 'Contact and all their data were deleted.'
    : imp
      ? `Imported ${imp[1]} new and updated ${imp[2]} existing contacts${imp[4] !== '0' ? `, created ${imp[4]} organizations` : ''}${imp[3] !== '0' ? ` (${imp[3]} rows skipped: no valid email)` : ''}.`
      : undefined;
  return c.html(<ContactsPage auth={c.get('auth')} csrf={c.get('csrf')} rows={rows.slice(0, PAGE)} q={q} page={page} hasMore={rows.length > PAGE} notice={notice} />);
});

contacts.post('/contacts/import', async (c) => {
  if (!isAdmin(c.get('auth').role)) return c.text('Forbidden', 403);
  const file = (await c.req.parseBody())['file'];
  const fail = (error: string) =>
    c.html(<ContactsPage auth={c.get('auth')} csrf={c.get('csrf')} rows={[]} q="" page={1} hasMore={false} error={error} />, 400);
  if (!(file instanceof File) || !file.size) return fail('Choose a CSV file to import.');
  if (file.size > 2 * 1024 * 1024) return fail('The file must be at most 2 MB.');
  const r = await importContacts(c.get('ws'), await file.text());
  if (typeof r === 'string') return fail(r);
  await auditStmt(c.get('ws'), null, agentActor(c.get('auth')), 'contacts.import', `${r.created} new, ${r.updated} updated`).run();
  return c.redirect(`/contacts?imported=${r.created}-${r.updated}-${r.skipped}-${r.orgs}`, 303);
});

// --- Organizations -------------------------------------------------------------
// Registered before /contacts/:id so "orgs" is never taken for a contact id.

contacts.get('/contacts/orgs', async (c) => {
  const auth = c.get('auth');
  const rows = await c.get('ws').all<OrgRow & { people: number; open: number }>(
    `SELECT o.*, (SELECT COUNT(*) FROM contacts ct WHERE ct.workspace_id = o.workspace_id AND ct.organization_id = o.id) AS people,
       (SELECT COUNT(*) FROM tickets t JOIN contacts ct ON ct.workspace_id = t.workspace_id AND ct.id = t.contact_id
        WHERE t.workspace_id = o.workspace_id AND ct.organization_id = o.id AND t.status IN ('new','open','pending','on_hold')) AS open
     FROM organizations o WHERE o.workspace_id = ?1 ORDER BY o.name LIMIT 500`,
  );
  const error = c.req.query('error');
  return c.html(
    <Layout title="Organizations" csrf={c.get('csrf')} auth={auth} nav="contacts" notice={c.req.query('saved') ? 'Saved.' : undefined}>
      <div class="page-head">
        <h1>Organizations</h1>
        <a href="/contacts">People</a>
      </div>
      {error ? (
        <p class="flash error" role="alert">
          {error === 'exists' ? 'An organization with that name or domain exists.' : error === 'freemail' ? 'Use a company domain, not a shared mail provider.' : error === 'domain' ? 'Enter a domain like acme.com.' : 'Give the organization a name.'}
        </p>
      ) : null}
      {rows.length ? (
        <table class="list">
          <thead>
            <tr>
              <th>Name</th>
              <th class="hide-sm">Domain</th>
              <th>People</th>
              <th>Open tickets</th>
              <th class="hide-sm">SLA</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr>
                <td>
                  <a href={`/contacts/orgs/${o.id}`}>{o.name}</a>
                </td>
                <td class="hide-sm muted">{o.domain ?? '—'}</td>
                <td>{o.people}</td>
                <td>{o.open}</td>
                <td class="hide-sm">{o.sla_percent ? `⚡ ${o.sla_percent}%` : <span class="muted">standard</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div class="empty">No organizations yet. Add one with its email domain and its people are grouped automatically.</div>
      )}
      <form method="post" action="/contacts/orgs" class="card row">
        <Csrf token={c.get('csrf')} />
        <label>
          Name <input name="name" required maxlength={100} placeholder="Acme Inc." />
        </label>
        <label>
          Email domain <input name="domain" maxlength={100} placeholder="acme.com" />
        </label>
        <div class="stack">
          <span>&nbsp;</span>
          <button type="submit">Add organization</button>
        </div>
      </form>
    </Layout>,
  );
});

contacts.post('/contacts/orgs', async (c) => {
  const b = await c.req.parseBody();
  const rawDomain = str(b['domain']);
  const domain = rawDomain ? normDomain(rawDomain) : null;
  if (rawDomain && !domain) return c.redirect('/contacts/orgs?error=domain', 303);
  const r = await createOrg(c.get('ws'), str(b['name']), domain, null);
  if (typeof r === 'string') return c.redirect(`/contacts/orgs?error=${r.includes('shared') ? 'freemail' : r.includes('exists') ? 'exists' : 'name'}`, 303);
  await auditStmt(c.get('ws'), null, agentActor(c.get('auth')), 'org.create', r.name).run();
  return c.redirect(`/contacts/orgs/${r.id}`, 303);
});

contacts.get('/contacts/orgs/:id', async (c) => {
  const ws = c.get('ws');
  const org = await ws.first<OrgRow>('SELECT * FROM organizations WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!org) return c.notFound();
  const [people, tickets] = await Promise.all([
    ws.all<ContactRow>('SELECT * FROM contacts WHERE workspace_id = ?1 AND organization_id = ?2 ORDER BY name, email LIMIT 500', org.id),
    ws.all<TicketRow & { contact_email: string | null }>(
      `SELECT t.*, ct.email AS contact_email FROM tickets t JOIN contacts ct ON ct.workspace_id = t.workspace_id AND ct.id = t.contact_id
       WHERE t.workspace_id = ?1 AND ct.organization_id = ?2 ORDER BY t.updated_at DESC LIMIT 50`,
      org.id,
    ),
  ]);
  const csrf = c.get('csrf');
  return c.html(
    <Layout title={org.name} csrf={csrf} auth={c.get('auth')} nav="contacts" notice={c.req.query('saved') ? 'Saved.' : undefined}>
      <p class="small">
        <a href="/contacts/orgs">← Organizations</a>
      </p>
      <h1>{org.name}</h1>
      <div class="ticket-layout">
        <section class="card">
          <h2>Tickets</h2>
          {tickets.length ? (
            <ul class="plain">
              {tickets.map((t) => (
                <li>
                  <a href={`/tickets/${t.number}`}>
                    #{t.number} {t.subject}
                  </a>{' '}
                  <StatusBadge status={t.status} /> <span class="muted small">{t.contact_email}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted">No tickets yet.</p>
          )}
        </section>
        <aside>
          <form method="post" action={`/contacts/orgs/${org.id}`} class="card stack">
            <Csrf token={csrf} />
            <h2>Details</h2>
            <label>
              Name <input name="name" required maxlength={100} value={org.name} />
            </label>
            <label>
              Email domain <input value={org.domain ?? ''} disabled />
            </label>
            <label>
              Notes <textarea name="notes" rows={4} maxlength={2000}>{org.notes ?? ''}</textarea>
            </label>
            <label>
              SLA targets
              <select name="sla_percent" disabled={!isAdmin(c.get('auth').role)}>
                <option value="">Standard</option>
                {ORG_SLA_PERCENTS.map((p) => (
                  <option value={String(p)} selected={org.sla_percent === p}>
                    {p}% of standard ({p === 25 ? '4×' : p === 50 ? '2×' : '1.33×'} faster)
                  </option>
                ))}
              </select>
              <span class="muted small">Applies to new tickets and priority changes from this organization's people.</span>
            </label>
            <button type="submit" class="secondary">
              Save
            </button>
          </form>
          <div class="card">
            <h2>People</h2>
            {people.length ? (
              <ul class="plain">
                {people.map((p) => (
                  <li>
                    <a href={`/contacts/${p.id}`}>{p.name || p.email}</a>
                  </li>
                ))}
              </ul>
            ) : (
              <p class="muted small">Nobody yet.</p>
            )}
          </div>
          <form method="post" action={`/contacts/orgs/${org.id}/delete`} data-confirm="Delete this organization? Its people and tickets stay.">
            <Csrf token={csrf} />
            <button type="submit" class="link small">
              Delete organization
            </button>
          </form>
        </aside>
      </div>
    </Layout>,
  );
});

contacts.post('/contacts/orgs/:id', async (c) => {
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const name = str(b['name']).slice(0, 100);
  if (!name) return c.redirect(`/contacts/orgs/${c.req.param('id')}`, 303);
  const clash = await ws.first('SELECT id FROM organizations WHERE workspace_id = ?1 AND name = ?2 AND id != ?3', name, c.req.param('id'));
  if (clash) return c.redirect('/contacts/orgs?error=exists', 303);
  const r = await ws.run('UPDATE organizations SET name = ?2, notes = ?3 WHERE workspace_id = ?1 AND id = ?4', name, str(b['notes']).slice(0, 2000) || null, c.req.param('id'));
  if (!r.meta.changes) return c.notFound();
  // The SLA scale is a service-level commitment, so only admins change it.
  if (b['sla_percent'] !== undefined && isAdmin(c.get('auth').role)) {
    const raw = str(b['sla_percent']);
    const pct = (ORG_SLA_PERCENTS as readonly number[]).includes(Number(raw)) ? Number(raw) : null;
    const before = await ws.first<{ sla_percent: number | null }>('SELECT sla_percent FROM organizations WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
    if ((before?.sla_percent ?? null) !== pct) {
      await ws.batch([
        ws.prepare('UPDATE organizations SET sla_percent = ?2 WHERE workspace_id = ?1 AND id = ?3', pct, c.req.param('id')),
        auditStmt(ws, null, agentActor(c.get('auth')), 'org.sla', `${name}: ${pct ? pct + '%' : 'standard'}`),
      ]);
    }
  }
  return c.redirect(`/contacts/orgs/${c.req.param('id')}?saved=1`, 303);
});

contacts.post('/contacts/orgs/:id/delete', async (c) => {
  if (!isAdmin(c.get('auth').role)) return c.text('Forbidden', 403);
  const ws = c.get('ws');
  const id = c.req.param('id');
  const r = await ws.run('DELETE FROM organizations WHERE workspace_id = ?1 AND id = ?2', id);
  if (!r.meta.changes) return c.notFound();
  await ws.batch([
    ws.prepare('UPDATE contacts SET organization_id = NULL WHERE workspace_id = ?1 AND organization_id = ?2', id),
    auditStmt(ws, null, agentActor(c.get('auth')), 'org.delete', id),
  ]);
  return c.redirect('/contacts/orgs?saved=1', 303);
});

async function getContactRow(ws: Scoped, id: string): Promise<ContactRow | null> {
  return ws.first<ContactRow>('SELECT * FROM contacts WHERE workspace_id = ?1 AND id = ?2', id);
}

contacts.get('/contacts/:id', async (c) => {
  const ws = c.get('ws');
  const auth = c.get('auth');
  const contact = await getContactRow(ws, c.req.param('id'));
  if (!contact) return c.notFound();
  const [tickets, orgs, membership] = await Promise.all([
    ws.all<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at DESC LIMIT 200', contact.id),
    ws.all<{ id: string; name: string }>('SELECT id, name FROM organizations WHERE workspace_id = ?1 ORDER BY name LIMIT 500'),
    ws.first<{ organization_id: string | null }>('SELECT organization_id FROM contacts WHERE workspace_id = ?1 AND id = ?2', contact.id),
  ]);
  const contactOrg = membership?.organization_id ?? null;
  const csrf = c.get('csrf');
  return c.html(
    <Layout title={contact.name || contact.email || 'Contact'} csrf={csrf} auth={auth} nav="contacts" notice={c.req.query('saved') ? 'Saved.' : undefined}>
      <p class="small">
        <a href="/contacts">← Contacts</a>
      </p>
      <h1>{contact.name || contact.email}</h1>
      <div class="ticket-layout">
        <section>
          <div class="card">
            <h2>Tickets</h2>
            {tickets.length ? (
              <ul class="plain">
                {tickets.map((t) => (
                  <li>
                    <a href={`/tickets/${t.number}`}>
                      #{t.number} {t.subject}
                    </a>{' '}
                    <StatusBadge status={t.status} /> <span class="muted small"><Time ms={t.created_at} /></span>
                  </li>
                ))}
              </ul>
            ) : (
              <p class="muted">No tickets.</p>
            )}
          </div>
        </section>
        <aside>
          <form method="post" action={`/contacts/${contact.id}`} class="card stack">
            <Csrf token={csrf} />
            <h2>Details</h2>
            <label>
              Name <input name="name" maxlength={200} value={contact.name ?? ''} />
            </label>
            <label>
              Email <input value={contact.email ?? ''} disabled />
            </label>
            <label>
              Phone <input name="phone" maxlength={50} value={contact.phone ?? ''} />
            </label>
            <label>
              Internal notes <span class="muted small">(agents only)</span>
              <textarea name="notes" rows={3} maxlength={2000}>
                {contact.notes ?? ''}
              </textarea>
            </label>
            <label>
              Organization
              <select name="organization">
                <option value="">None</option>
                {orgs.map((o) => (
                  <option value={o.id} selected={contactOrg === o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" class="secondary">
              Save
            </button>
          </form>
          {isAdmin(auth.role) ? (
          <form method="post" action={`/contacts/${contact.id}/merge`} class="card stack" data-confirm="Merge into the other contact? Their tickets move there, future replies go to that address, and this contact is removed. This cannot be undone.">
            <Csrf token={csrf} />
            <h2>Merge</h2>
            <p class="small muted">Same person, another address? Move this contact's tickets to the other contact and remove this one.</p>
            <label>
              Other contact's email <input name="into" type="email" required maxlength={254} />
            </label>
            <button type="submit" class="secondary">
              Merge into that contact
            </button>
          </form>
          ) : null}
          <div class="card">
            <h2>Privacy</h2>
            <p class="small muted">Requests under GDPR and similar laws.</p>
            <p>
              <a class="button secondary" href={`/contacts/${contact.id}/export`}>
                Export their data (JSON)
              </a>
            </p>
            {isAdmin(auth.role) ? (
              <form method="post" action={`/contacts/${contact.id}/erase`} class="stack" data-confirm="Permanently delete this contact, all their tickets, messages and attachments? This cannot be undone.">
                <Csrf token={csrf} />
                <label>
                  Type <code>ERASE</code> to confirm <input name="confirm" required pattern="ERASE" autocomplete="off" />
                </label>
                <button type="submit" class="danger">
                  Erase contact and {tickets.length} {tickets.length === 1 ? 'ticket' : 'tickets'}
                </button>
              </form>
            ) : (
              <p class="small muted">Only admins can erase contacts.</p>
            )}
          </div>
        </aside>
      </div>
    </Layout>,
  );
});

contacts.post('/contacts/:id/merge', async (c) => {
  // Irreversible and it redirects replies to another address: admins only, like erase.
  if (!isAdmin(c.get('auth').role)) return c.text('Forbidden', 403);
  const ws = c.get('ws');
  const source = await getContactRow(ws, c.req.param('id'));
  if (!source) return c.notFound();
  const email = normEmail(str((await c.req.parseBody())['into']));
  const target = email ? await ws.first<ContactRow>('SELECT * FROM contacts WHERE workspace_id = ?1 AND email = ?2', email) : null;
  if (!target || target.id === source.id) return c.text('Enter the email of another existing contact.', 400);
  await ws.batch([
    ws.prepare('UPDATE tickets SET contact_id = ?2 WHERE workspace_id = ?1 AND contact_id = ?3', target.id, source.id),
    ws.prepare("UPDATE messages SET author_id = ?2 WHERE workspace_id = ?1 AND author_type = 'contact' AND author_id = ?3", target.id, source.id),
    ws.prepare('UPDATE csat_ratings SET contact_id = ?2 WHERE workspace_id = ?1 AND contact_id = ?3', target.id, source.id),
    // Old magic links were issued to the old address; they stop working.
    ws.prepare('DELETE FROM portal_tokens WHERE workspace_id = ?1 AND contact_id = ?2', source.id),
    ws.prepare(
      'UPDATE contacts SET name = COALESCE(name, ?2), phone = COALESCE(phone, ?3), organization_id = COALESCE(organization_id, (SELECT organization_id FROM contacts WHERE workspace_id = ?1 AND id = ?5)) WHERE workspace_id = ?1 AND id = ?4',
      source.name,
      source.phone,
      target.id,
      source.id,
    ),
    // The target is now the requester on these tickets; drop them as a CC so replies aren't sent twice.
    ws.prepare('DELETE FROM ticket_ccs WHERE workspace_id = ?1 AND email = ?2 AND ticket_id IN (SELECT id FROM tickets WHERE workspace_id = ?1 AND contact_id = ?3)', target.email ?? '', target.id),
    ws.prepare('DELETE FROM contacts WHERE workspace_id = ?1 AND id = ?2', source.id),
    auditStmt(ws, null, agentActor(c.get('auth')), 'contact.merge', `${source.id} → ${target.id}`),
  ]);
  return c.redirect(`/contacts/${target.id}?saved=1`, 303);
});

contacts.post('/contacts/:id', async (c) => {
  const ws = c.get('ws');
  const contact = await getContactRow(ws, c.req.param('id'));
  if (!contact) return c.notFound();
  const b = await c.req.parseBody();
  const orgId = str(b['organization']);
  // Only this workspace's organizations can be chosen.
  const org = orgId ? await ws.first<{ id: string }>('SELECT id FROM organizations WHERE workspace_id = ?1 AND id = ?2', orgId) : null;
  if (orgId && !org) return c.text('Unknown organization', 400);
  await ws.run(
    'UPDATE contacts SET name = ?2, phone = ?3, organization_id = ?4, notes = ?6 WHERE workspace_id = ?1 AND id = ?5',
    str(b['name']).slice(0, 200) || null,
    str(b['phone']).slice(0, 50) || null,
    org?.id ?? null,
    contact.id,
    (typeof b['notes'] === 'string' ? b['notes'].replace(/\r\n/g, '\n').trim().slice(0, 2000) : '') || null,
  );
  return c.redirect(`/contacts/${contact.id}?saved=1`, 303);
});

/** Everything we hold about one requester (without internal notes, which are staff working data). */
contacts.get('/contacts/:id/export', async (c) => {
  const ws = c.get('ws');
  const contact = await getContactRow(ws, c.req.param('id'));
  if (!contact) return c.notFound();
  const tickets = await ws.all<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at', contact.id);
  // Three queries for the whole contact rather than three per ticket: a
  // long-standing customer would otherwise run past the per-request query limit.
  const MINE = 'ticket_id IN (SELECT id FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2)';
  const [allMessages, allFiles, allRatings] = await Promise.all([
    ws.all<{ ticket_id: string; author_type: string; author_name: string | null; body_text: string; created_at: number }>(
      `SELECT ticket_id, author_type, author_name, body_text, created_at FROM messages WHERE workspace_id = ?1 AND public = 1 AND ${MINE} ORDER BY created_at`,
      contact.id,
    ),
    // Only files on public messages, like the portal: internal notes (and
    // messages a merge turned into notes) are staff working data.
    ws.all<{ ticket_id: string; filename: string; content_type: string; size: number }>(
      `SELECT a.ticket_id, a.filename, a.content_type, a.size FROM attachments a
       JOIN messages m ON m.workspace_id = a.workspace_id AND m.id = a.message_id AND m.public = 1
       WHERE a.workspace_id = ?1 AND a.${MINE} ORDER BY a.created_at`,
      contact.id,
    ),
    ws.all<{ ticket_id: string; rating: string | null; comment: string | null }>(`SELECT ticket_id, rating, comment FROM csat_ratings WHERE workspace_id = ?1 AND ${MINE}`, contact.id),
  ]);
  const byTicket = <T extends { ticket_id: string }>(rows: T[]) => {
    const map = new Map<string, T[]>();
    for (const r of rows) {
      const list = map.get(r.ticket_id);
      if (list) list.push(r);
      else map.set(r.ticket_id, [r]);
    }
    return map;
  };
  const messagesOf = byTicket(allMessages);
  const filesOf = byTicket(allFiles);
  const ratingOf = byTicket(allRatings);
  const out = [];
  for (const t of tickets) {
    const messages = messagesOf.get(t.id) ?? [];
    const files = (filesOf.get(t.id) ?? []).map((f) => ({ filename: f.filename, content_type: f.content_type, size: f.size }));
    const rated = ratingOf.get(t.id)?.[0];
    const csat = rated ? { rating: rated.rating, comment: rated.comment } : null;
    out.push({
      number: t.number,
      subject: t.subject,
      status: t.status,
      channel: t.channel,
      created_at: new Date(t.created_at).toISOString(),
      messages: messages.map((m) => ({ from: m.author_type, name: m.author_name, body: m.body_text, at: new Date(m.created_at).toISOString() })),
      attachments: files,
      satisfaction: csat?.rating ? csat : null,
    });
  }
  // Audit by id only: an erase later must not leave the email behind in the log.
  await auditStmt(ws, null, agentActor(c.get('auth')), 'contact.export', contact.id).run();
  const body = JSON.stringify(
    { exported_at: new Date().toISOString(), workspace: c.get('auth').workspace.name, contact: { name: contact.name, email: contact.email, phone: contact.phone, created_at: new Date(contact.created_at).toISOString() }, tickets: out },
    null,
    2,
  );
  return c.body(body, 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="contact-${contact.id}.json"`,
    'Cache-Control': 'private, no-store',
  });
});

contacts.post('/contacts/:id/erase', async (c) => {
  const auth = c.get('auth');
  if (!isAdmin(auth.role)) return c.text('Forbidden', 403);
  const ws = c.get('ws');
  const contact = await getContactRow(ws, c.req.param('id'));
  if (!contact) return c.notFound();
  if (str((await c.req.parseBody())['confirm']) !== 'ERASE') return c.text('Type ERASE to confirm.', 400);
  const tickets = await ws.all<{ id: string }>('SELECT id FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2', contact.id);
  const n = await deleteTickets(
    c.env,
    ws,
    tickets.map((t) => t.id),
    { deps: depsFrom(c), reason: 'erasure' },
  );
  const strayFiles = await ws.all<{ r2_key: string }>(
    "SELECT r2_key FROM attachments WHERE workspace_id = ?1 AND message_id IN (SELECT id FROM messages WHERE workspace_id = ?1 AND author_type = 'contact' AND author_id = ?2)",
    contact.id,
  );
  if (strayFiles.length && c.env.FILES) await c.env.FILES.delete(strayFiles.slice(0, 1000).map((f) => f.r2_key));
  // The address also survives in text we wrote ourselves: the note left on a
  // ticket their ticket was merged into, and the activity log of tickets they
  // were copied on. Blank it there (the notes and entries themselves stay).
  const email = contact.email ?? '';
  const mentions = email
    ? await ws.all<{ id: string; body_text: string }>(
        "SELECT id, body_text FROM messages WHERE workspace_id = ?1 AND author_type = 'system' AND instr(lower(body_text), ?2) > 0 LIMIT 200",
        email,
      )
    : [];
  // Whole addresses only: erasing ann@x.test must not touch joann@x.test or ann@x.test.uk.
  const pattern = new RegExp(`(?<![a-z0-9._%+-])${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-]|\\.[a-z0-9])`, 'gi');
  const scrub = (text: string) => text.replace(pattern, '[erased]');
  const ccLog = email
    ? await ws.all<{ id: string; detail: string }>("SELECT id, detail FROM audit_log WHERE workspace_id = ?1 AND action = 'cc' AND instr(lower(detail), ?2) > 0 LIMIT 200", email)
    : [];
  // Stored webhook payloads that quote the address from another ticket (the
  // merge note, a message they wrote there) go as a whole: a delivery record
  // can't be edited without breaking its signature, and must not be retried.
  const quoted = email
    ? (await ws.all<{ id: string; payload: string }>('SELECT id, payload FROM webhook_deliveries WHERE workspace_id = ?1 AND instr(lower(payload), ?2) > 0 LIMIT 500', email))
        // In raw JSON a line break is the two characters \n; don't let that "n" pass for part of an address.
        .map((d) => ({ id: d.id, text: d.payload.replace(/\\[nrt]/g, ' ') }))
        .filter((d) => scrub(d.text) !== d.text)
        .map((d) => d.id)
    : [];
  const scrubbed = [
    ...(quoted.length ? [ws.prepare('DELETE FROM webhook_deliveries WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2))', JSON.stringify(quoted))] : []),
    ...mentions
      .map((m) => ({ id: m.id, text: scrub(m.body_text), was: m.body_text }))
      .filter((m) => m.text !== m.was)
      .map((m) => ws.prepare('UPDATE messages SET body_text = ?2, body_html = ?3 WHERE workspace_id = ?1 AND id = ?4', m.text, textToHtml(m.text), m.id)),
    ...ccLog.map((a) => ws.prepare('UPDATE audit_log SET detail = ?2 WHERE workspace_id = ?1 AND id = ?3', scrub(a.detail), a.id)),
  ];
  await ws.batch([
    // Reply notifications quote the requester; drop them for tickets they wrote on.
    ws.prepare(
      "DELETE FROM notifications WHERE workspace_id = ?1 AND kind = 'reply' AND ticket_id IN (SELECT ticket_id FROM messages WHERE workspace_id = ?1 AND author_type = 'contact' AND author_id = ?2)",
      contact.id,
    ),
    // Their messages that ended up on other tickets (e.g. after a merge) go too.
    ws.prepare("DELETE FROM attachments WHERE workspace_id = ?1 AND message_id IN (SELECT id FROM messages WHERE workspace_id = ?1 AND author_type = 'contact' AND author_id = ?2)", contact.id),
    ws.prepare("DELETE FROM messages WHERE workspace_id = ?1 AND author_type = 'contact' AND author_id = ?2", contact.id),
    ws.prepare('DELETE FROM portal_tokens WHERE workspace_id = ?1 AND contact_id = ?2', contact.id),
    ws.prepare('DELETE FROM ticket_ccs WHERE workspace_id = ?1 AND email = ?2', contact.email ?? ''),
    ...scrubbed,
    ws.prepare('DELETE FROM csat_ratings WHERE workspace_id = ?1 AND contact_id = ?2', contact.id),
    ws.prepare('DELETE FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2', contact.email ?? ''),
    ws.prepare('DELETE FROM contacts WHERE workspace_id = ?1 AND id = ?2', contact.id),
    // The audit entry deliberately omits the email: the point is to forget it.
    auditStmt(ws, null, agentActor(auth), 'contact.erase', `${n} tickets`),
  ]);
  return c.redirect('/contacts?erased=1', 303);
});
