import { FREEMAIL } from './blocklist';
import { newId, now, type Scoped } from './db';

export interface OrgRow {
  id: string;
  name: string;
  domain: string | null;
  notes: string | null;
  /** Percent of the standard SLA targets (NULL = standard). */
  sla_percent?: number | null;
  created_at: number;
}

/** Id and name of every organization, for pickers (rules, filters). */
export function orgChoices(ws: Scoped): Promise<{ id: string; name: string }[]> {
  return ws.all<{ id: string; name: string }>('SELECT id, name FROM organizations WHERE workspace_id = ?1 ORDER BY name LIMIT 500');
}

export function normDomain(raw: string): string | null {
  const d = raw.trim().toLowerCase().replace(/^@/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && d.length <= 100 ? d : null;
}

export async function orgForEmail(ws: Scoped, email: string | null): Promise<string | null> {
  const domain = email?.split('@')[1]?.toLowerCase();
  if (!domain || FREEMAIL.has(domain)) return null;
  const r = await ws.first<{ id: string }>('SELECT id FROM organizations WHERE workspace_id = ?1 AND domain = ?2', domain);
  return r?.id ?? null;
}

/** Creates an organization and links existing contacts on its domain. */
export async function createOrg(ws: Scoped, name: string, domain: string | null, notes: string | null): Promise<OrgRow | string> {
  const n = name.trim().slice(0, 100);
  if (!n) return 'Name is required.';
  if (domain && FREEMAIL.has(domain)) return 'That is a shared mail provider; organizations need a company domain.';
  if (await ws.first('SELECT id FROM organizations WHERE workspace_id = ?1 AND (name = ?2 OR (domain IS NOT NULL AND domain = ?3))', n, domain ?? '')) {
    return 'An organization with that name or domain exists.';
  }
  const org: OrgRow = { id: newId(), name: n, domain, notes: notes?.slice(0, 2000) || null, created_at: now() };
  await ws.batch([
    ws.prepare('INSERT INTO organizations (workspace_id, id, name, domain, notes, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)', org.id, org.name, org.domain, org.notes, org.created_at),
    ...(domain
      ? // Suffix match without LIKE: D1 refuses LIKE patterns over 50 bytes, which a long company domain exceeds.
        [ws.prepare('UPDATE contacts SET organization_id = ?2 WHERE workspace_id = ?1 AND organization_id IS NULL AND substr(email, -length(?3)) = ?3', org.id, `@${domain}`)]
      : []),
  ]);
  return org;
}
