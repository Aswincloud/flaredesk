import { FREEMAIL } from './blocklist';
import { parseCsv } from './csv';
import { newId, now, type Scoped } from './db';
import { EMAIL_RE, normEmail } from './text';

// Contact CSV import for teams moving from another tool or a spreadsheet.
// Built to a fixed D1 query budget (a few reads plus chunked batches)
// instead of per-row upserts, so a large file can't exhaust the
// per-request query limit.

export const MAX_CONTACT_ROWS = 1000;
const MAX_NEW_ORGS = 100;
const CHUNK = 100;

const ALIASES: Record<string, string[]> = {
  email: ['email', 'e-mail', 'email address', 'mail'],
  name: ['name', 'full name', 'contact', 'contact name', 'customer'],
  phone: ['phone', 'phone number', 'telephone', 'mobile'],
  organization: ['organization', 'organisation', 'company', 'account', 'org'],
};

export interface ContactImportResult {
  created: number;
  updated: number;
  skipped: number;
  orgs: number;
}

export async function importContacts(ws: Scoped, text: string): Promise<ContactImportResult | string> {
  const rows = parseCsv(text, MAX_CONTACT_ROWS);
  if (rows.length < 2) return 'The CSV needs a header row and at least one contact.';
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const col = Object.fromEntries(Object.entries(ALIASES).map(([k, names]) => [k, header.findIndex((h) => names.includes(h))]));
  if (col['email']! < 0) return 'The CSV needs an "email" column.';
  const get = (r: string[], k: string) => (col[k]! >= 0 ? (r[col[k]!] ?? '').trim() : '');

  // Last row wins for duplicate emails within the file.
  const byEmail = new Map<string, { email: string; name: string | null; phone: string | null; org: string | null }>();
  let skipped = 0;
  for (const r of rows.slice(1, MAX_CONTACT_ROWS + 1)) {
    const email = normEmail(get(r, 'email'));
    if (!EMAIL_RE.test(email) || email.length > 320) {
      skipped++;
      continue;
    }
    byEmail.set(email, { email, name: get(r, 'name').slice(0, 200) || null, phone: get(r, 'phone').slice(0, 50) || null, org: get(r, 'organization').slice(0, 100) || null });
  }
  const people = [...byEmail.values()];
  if (!people.length) return 'No rows had a valid email address.';

  const [existing, orgs] = await Promise.all([
    ws.all<{ id: string; email: string }>('SELECT id, email FROM contacts WHERE workspace_id = ?1 AND email IN (SELECT value FROM json_each(?2))', JSON.stringify(people.map((p) => p.email))),
    ws.all<{ id: string; name: string; domain: string | null }>('SELECT id, name, domain FROM organizations WHERE workspace_id = ?1 LIMIT 5000'),
  ]);
  const known = new Map(existing.map((e) => [e.email, e.id]));
  const orgByName = new Map(orgs.map((o) => [o.name.toLowerCase(), o.id]));
  const orgByDomain = new Map(orgs.filter((o) => o.domain).map((o) => [o.domain!, o.id]));

  const stmts: D1PreparedStatement[] = [];
  const t = now();
  let newOrgs = 0;
  const orgFor = (p: { email: string; org: string | null }): string | null => {
    if (p.org) {
      const id = orgByName.get(p.org.toLowerCase());
      if (id) return id;
      if (newOrgs < MAX_NEW_ORGS) {
        const nid = newId();
        orgByName.set(p.org.toLowerCase(), nid);
        newOrgs++;
        stmts.push(ws.prepare('INSERT INTO organizations (workspace_id, id, name, domain, notes, created_at) VALUES (?1, ?2, ?3, NULL, NULL, ?4)', nid, p.org, t));
        return nid;
      }
    }
    const domain = p.email.split('@')[1]!;
    return FREEMAIL.has(domain) ? null : (orgByDomain.get(domain) ?? null);
  };

  let created = 0;
  let updated = 0;
  for (const p of people) {
    const org = orgFor(p);
    const id = known.get(p.email);
    if (id) {
      // Fill blanks only: never overwrite what an agent may have corrected.
      stmts.push(
        ws.prepare(
          'UPDATE contacts SET name = COALESCE(name, ?2), phone = COALESCE(phone, ?3), organization_id = COALESCE(organization_id, ?4) WHERE workspace_id = ?1 AND id = ?5',
          p.name,
          p.phone,
          org,
          id,
        ),
      );
      updated++;
    } else {
      // Upsert: an inbound email may create the same person mid-import.
      stmts.push(
        ws.prepare(
          `INSERT INTO contacts (workspace_id, id, name, email, phone, created_at, organization_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT (workspace_id, email) DO UPDATE SET name = COALESCE(name, excluded.name), phone = COALESCE(phone, excluded.phone),
             organization_id = COALESCE(organization_id, excluded.organization_id)`,
          newId(),
          p.name,
          p.email,
          p.phone,
          t,
          org,
        ),
      );
      created++;
    }
  }
  for (let i = 0; i < stmts.length; i += CHUNK) await ws.batch(stmts.slice(i, i + CHUNK));
  return { created, updated, skipped, orgs: newOrgs };
}
