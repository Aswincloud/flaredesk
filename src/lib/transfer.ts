import type { Actor } from './audit';
import { auditStmt } from './audit';
import type { Scoped } from './db';
import { newId, now } from './db';
import { EMAIL_RE, normEmail, textToHtml, truncate } from './text';
import { MAX_ENTRY_MINUTES } from './timetrack';
import { fieldOptions, listFields, MAX_FIELDS, normalizeValue, saveFieldValues, type FieldRow } from './fields';
import { createOrg, normDomain } from './orgs';
import { FREEMAIL } from './blocklist';
import {
  isPriority,
  isStatus,
  MAX_BODY,
  MAX_SUBJECT,
  nextTicketNumber,
  normTags,
  ORG_SLA_PERCENTS,
  upsertContact,
  type TicketRow,
} from './tickets';

// Workspace export / import as one JSON document ("flaredesk-export" v1).
// Export holds everything needed to move a helpdesk; secrets (password hashes,
// API keys, webhook secrets, tokens) are never included. Import adds tickets,
// contacts, macros and articles to the current workspace with fresh ids and
// numbers; it never overwrites existing data.

/**
 * A requester address from an import file, or '' when it isn't one. Other
 * tools' exports put names or ids in a "requester" column; stored as an
 * address, every reply to that "contact" would be mail that cannot be sent.
 */
function importedEmail(v: unknown): string {
  const e = typeof v === 'string' ? normEmail(v) : '';
  return EMAIL_RE.test(e) ? e : '';
}

export const EXPORT_FORMAT = 'flaredesk-export';
// ~4 D1 queries per ticket; bounded so one request stays inside D1's
// per-invocation query limit (split bigger exports into several files).
export const MAX_IMPORT_TICKETS = 200;
export const MAX_IMPORT_CONTACTS = 5000;

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const ms = (s: unknown): number | null => {
  if (typeof s !== 'string') return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

export async function exportWorkspace(ws: Scoped, workspace: { name: string; slug: string }) {
  const [users, contacts, tickets, messages, tags, attachments, macros, articles, groups, sla, fieldDefs, fieldVals, timeRows] = await Promise.all([
    ws.all<{ id: string; name: string; email: string; role: string }>(
      'SELECT u.id, u.name, u.email, m.role FROM users u JOIN memberships m ON m.workspace_id = u.workspace_id AND m.user_id = u.id WHERE u.workspace_id = ?1',
    ),
    ws.all<{ id: string; name: string | null; email: string | null; phone: string | null; created_at: number; org: string | null }>(
      `SELECT c.id, c.name, c.email, c.phone, c.created_at, o.name AS org FROM contacts c
       LEFT JOIN organizations o ON o.workspace_id = c.workspace_id AND o.id = c.organization_id WHERE c.workspace_id = ?1`,
    ),
    ws.all<TicketRow>('SELECT * FROM tickets WHERE workspace_id = ?1 ORDER BY number'),
    ws.all<{ ticket_id: string; author_type: string; author_name: string | null; public: number; body_text: string; email_message_id: string | null; created_at: number }>(
      'SELECT ticket_id, author_type, author_name, public, body_text, email_message_id, created_at FROM messages WHERE workspace_id = ?1 ORDER BY created_at, rowid',
    ),
    ws.all<{ ticket_id: string; tag: string }>('SELECT ticket_id, tag FROM ticket_tags WHERE workspace_id = ?1'),
    ws.all<{ ticket_id: string; filename: string; content_type: string; size: number }>('SELECT ticket_id, filename, content_type, size FROM attachments WHERE workspace_id = ?1'),
    ws.all<{ name: string; body: string; set_status: string | null; is_note: number }>('SELECT name, body, set_status, is_note FROM macros WHERE workspace_id = ?1'),
    ws.all<{ slug: string; title: string; body: string; category: string | null; published: number }>('SELECT slug, title, body, category, published FROM articles WHERE workspace_id = ?1'),
    ws.all<{ id: string; name: string; round_robin: number }>('SELECT id, name, round_robin FROM groups WHERE workspace_id = ?1'),
    ws.all<{ priority: string; first_response_minutes: number; resolution_minutes: number }>('SELECT priority, first_response_minutes, resolution_minutes FROM sla_policies WHERE workspace_id = ?1'),
    ws.all<FieldRow>('SELECT id, key, label, type, options, public, position FROM custom_fields WHERE workspace_id = ?1 ORDER BY position'),
    ws.all<{ ticket_id: string; field_id: string; value: string }>('SELECT ticket_id, field_id, value FROM ticket_field_values WHERE workspace_id = ?1'),
    ws.all<{ ticket_id: string; user_id: string; minutes: number; note: string | null; created_at: number }>(
      'SELECT ticket_id, user_id, minutes, note, created_at FROM time_entries WHERE workspace_id = ?1 ORDER BY created_at',
    ),
  ]);
  const fieldKey = new Map(fieldDefs.map((f) => [f.id, f.key]));
  const userEmail = new Map(users.map((u) => [u.id, u.email]));
  const contactEmail = new Map(contacts.map((c) => [c.id, c.email]));
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  const byTicket = <T extends { ticket_id: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.ticket_id, [...(m.get(r.ticket_id) ?? []), r]);
    return m;
  };
  const msgs = byTicket(messages);
  const tg = byTicket(tags);
  const att = byTicket(attachments);
  const fv = byTicket(fieldVals);
  const tm = byTicket(timeRows);
  return {
    format: EXPORT_FORMAT,
    version: 1,
    exported_at: new Date().toISOString(),
    workspace,
    users: users.map((u) => ({ name: u.name, email: u.email, role: u.role })),
    groups: groups.map((g) => ({ name: g.name, round_robin: !!g.round_robin })),
    fields: fieldDefs.map((f) => ({ key: f.key, label: f.label, type: f.type, options: fieldOptions(f), public: !!f.public })),
    sla_policies: sla,
    organizations: (await ws.all<{ name: string; domain: string | null; notes: string | null; sla_percent: number | null }>('SELECT name, domain, notes, sla_percent FROM organizations WHERE workspace_id = ?1')).map((o) => ({ ...o })),
    contacts: contacts.map((c) => ({ name: c.name, email: c.email, phone: c.phone, organization: c.org, created_at: iso(c.created_at) })),
    tickets: tickets.map((t) => ({
      number: t.number,
      subject: t.subject,
      status: t.status,
      priority: t.priority,
      channel: t.channel,
      requester_email: t.contact_id ? (contactEmail.get(t.contact_id) ?? null) : null,
      assignee_email: t.assignee_id ? (userEmail.get(t.assignee_id) ?? null) : null,
      group: t.group_id ? (groupName.get(t.group_id) ?? null) : null,
      tags: (tg.get(t.id) ?? []).map((x) => x.tag),
      fields: Object.fromEntries((fv.get(t.id) ?? []).filter((v) => fieldKey.has(v.field_id)).map((v) => [fieldKey.get(v.field_id)!, v.value])),
      external_url: t.external_url,
      created_at: iso(t.created_at),
      updated_at: iso(t.updated_at),
      first_responded_at: iso(t.first_responded_at),
      solved_at: iso(t.solved_at),
      messages: (msgs.get(t.id) ?? []).map((m) => ({
        author_type: m.author_type,
        author_name: m.author_name,
        public: !!m.public,
        body: m.body_text,
        email_message_id: m.email_message_id,
        created_at: iso(m.created_at),
      })),
      time: (tm.get(t.id) ?? []).map((e) => ({ agent_email: userEmail.get(e.user_id) ?? null, minutes: e.minutes, note: e.note, created_at: iso(e.created_at) })),
      // File contents stay in R2; the export lists them for reference.
      attachments: (att.get(t.id) ?? []).map((a) => ({ filename: a.filename, content_type: a.content_type, size: a.size })),
    })),
    macros: macros.map((m) => ({ ...m, is_note: !!m.is_note })),
    articles: articles.map((a) => ({ ...a, published: !!a.published })),
  };
}

export interface ImportResult {
  tickets: number;
  messages: number;
  contacts: number;
  macros: number;
  articles: number;
  /** Tickets whose requester value was not an email address; imported without a requester. */
  noRequester: number;
}

const s = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** Validates the document shape and imports it. Returns an error string for bad input. */
export async function importWorkspace(ws: Scoped, doc: unknown, actor: Actor): Promise<ImportResult | string> {
  if (!doc || typeof doc !== 'object') return 'The file is not a JSON object.';
  const d = doc as Record<string, unknown>;
  if (d['format'] !== EXPORT_FORMAT || d['version'] !== 1) return `Not a ${EXPORT_FORMAT} v1 file.`;
  const tickets = Array.isArray(d['tickets']) ? (d['tickets'] as Record<string, unknown>[]) : [];
  if (tickets.length > MAX_IMPORT_TICKETS) return `At most ${MAX_IMPORT_TICKETS} tickets per import; split the file.`;
  const contactRows = Array.isArray(d['contacts']) ? (d['contacts'] as Record<string, unknown>[]) : [];
  if (contactRows.length > MAX_IMPORT_CONTACTS) return `At most ${MAX_IMPORT_CONTACTS} contacts per import; split the file.`;
  const result: ImportResult = { tickets: 0, messages: 0, contacts: 0, macros: 0, articles: 0, noRequester: 0 };

  const users = await ws.all<{ id: string; email: string }>('SELECT id, email FROM users WHERE workspace_id = ?1');
  const userByEmail = new Map(users.map((u) => [u.email.toLowerCase(), u.id]));
  // Collaborators can't own tickets anywhere else in the app; an import must not make them assignees either.
  const collaborators = new Set((await ws.all<{ user_id: string }>("SELECT user_id FROM memberships WHERE workspace_id = ?1 AND role = 'collaborator'")).map((m) => m.user_id));
  const contactsBefore = (await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1'))?.n ?? 0;

  // Groups and field definitions by name/key: reuse existing ones, create missing ones.
  for (const g of Array.isArray(d['groups']) ? (d['groups'] as Record<string, unknown>[]).slice(0, 100) : []) {
    const name = s(g?.['name'], 60).trim();
    if (name) await ws.run('INSERT OR IGNORE INTO groups (workspace_id, id, name, round_robin, created_at) VALUES (?1, ?2, ?3, ?4, ?5)', newId(), name, g['round_robin'] ? 1 : 0, now());
  }
  const groupByName = new Map((await ws.all<{ id: string; name: string }>('SELECT id, name FROM groups WHERE workspace_id = ?1')).map((g) => [g.name, g.id]));
  let defs = await listFields(ws);
  for (const f of Array.isArray(d['fields']) ? (d['fields'] as Record<string, unknown>[]).slice(0, MAX_FIELDS) : []) {
    const key = s(f?.['key'], 40).toLowerCase().replace(/[^a-z0-9_]/g, '');
    const type = ['text', 'number', 'select'].includes(f?.['type'] as string) ? (f['type'] as string) : null;
    if (!key || !type || defs.some((x) => x.key === key) || defs.length >= MAX_FIELDS) continue;
    const options = Array.isArray(f['options']) ? (f['options'] as unknown[]).filter((o): o is string => typeof o === 'string').map((o) => o.slice(0, 60)).slice(0, 50) : [];
    await ws.run(
      'INSERT INTO custom_fields (workspace_id, id, key, label, type, options, public, position, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
      newId(),
      key,
      s(f['label'], 60) || key,
      type,
      type === 'select' ? JSON.stringify(options) : null,
      f['public'] ? 1 : 0,
      defs.length,
      now(),
    );
    defs = await listFields(ws);
  }

  for (const o of Array.isArray(d['organizations']) ? (d['organizations'] as Record<string, unknown>[]).slice(0, 1000) : []) {
    const name = s(o?.['name'], 100).trim();
    if (!name) continue;
    // createOrg refuses duplicates and shared mail domains; either way the import goes on.
    await createOrg(ws, name, s(o['domain'], 100) ? normDomain(s(o['domain'], 100)) : null, s(o['notes'], 2000) || null);
    const pct = Number(o['sla_percent']);
    if ((ORG_SLA_PERCENTS as readonly number[]).includes(pct)) {
      await ws.run('UPDATE organizations SET sla_percent = ?2 WHERE workspace_id = ?1 AND name = ?3 AND sla_percent IS NULL', pct, name);
    }
  }
  // Contacts go in as upserts in batches: a query or three per contact (as the
  // ticket path does) runs an ordinary address book past D1's per-request
  // query limit and stops the import half-way.
  const orgs = await ws.all<{ id: string; name: string; domain: string | null }>('SELECT id, name, domain FROM organizations WHERE workspace_id = ?1');
  const orgByName = new Map(orgs.map((o) => [o.name, o.id]));
  const orgByDomain = new Map(orgs.filter((o) => o.domain).map((o) => [o.domain as string, o.id]));
  const people = new Map<string, { name: string | null; phone: string | null; org: string | null }>();
  for (const c of contactRows) {
    if (!c || typeof c !== 'object') continue;
    const email = importedEmail(c['email']);
    if (!email) continue;
    const seen = people.get(email);
    const name = s(c['name'], 200).trim() || null;
    const phone = s(c['phone'], 50).trim() || null;
    const org = orgByName.get(s(c['organization'], 100)) ?? null;
    people.set(email, { name: seen?.name ?? name, phone: seen?.phone ?? phone, org: seen?.org ?? org });
  }
  const contactStmts = [...people].map(([email, p]) => {
    const domain = email.split('@')[1] ?? '';
    // As everywhere else: a new contact joins the organization that owns its
    // mail domain; the organization named in the file fills in otherwise.
    // Existing contacts only have blanks filled, never overwritten.
    const byDomain = FREEMAIL.has(domain) ? null : (orgByDomain.get(domain) ?? null);
    return ws.prepare(
      `INSERT INTO contacts (workspace_id, id, name, email, phone, created_at, organization_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (workspace_id, email) DO UPDATE SET name = COALESCE(name, excluded.name), phone = COALESCE(phone, excluded.phone), organization_id = COALESCE(organization_id, ?8)`,
      newId(),
      p.name,
      email,
      p.phone,
      now(),
      byDomain ?? p.org,
      p.org,
    );
  });
  for (let i = 0; i < contactStmts.length; i += 90) await ws.batch(contactStmts.slice(i, i + 90));

  for (const t of tickets) {
    if (!t || typeof t !== 'object') continue;
    const subject = truncate(s(t['subject'], MAX_SUBJECT).replace(/[\r\n]+/g, ' ').trim() || '(no subject)', MAX_SUBJECT);
    const status = isStatus(t['status'] as string) ? (t['status'] as string) : 'open';
    const priority = isPriority(t['priority'] as string) ? (t['priority'] as string) : 'normal';
    const channel = ['email', 'web', 'api', 'chatwoot'].includes(t['channel'] as string) ? (t['channel'] as string) : 'api';
    const requester = importedEmail(t['requester_email']);
    const contact = requester ? await upsertContact(ws, { email: requester }) : null;
    if (!requester && s(t['requester_email'], 320).trim()) result.noRequester++;
    const assigneeUser = userByEmail.get(s(t['assignee_email'], 320).toLowerCase()) ?? null;
    const assignee = assigneeUser && !collaborators.has(assigneeUser) ? assigneeUser : null;
    const groupId = groupByName.get(s(t['group'], 60)) ?? null;
    const created = ms(t['created_at']) ?? now();
    const number = await nextTicketNumber(ws);
    const id = newId();
    const stmts: D1PreparedStatement[] = [
      ws.prepare(
        `INSERT INTO tickets (workspace_id, id, number, subject, status, priority, assignee_id, contact_id, channel, external_url,
           first_responded_at, solved_at, created_at, updated_at, group_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
        id,
        number,
        subject,
        status,
        priority,
        assignee,
        contact?.id ?? null,
        channel,
        /^https?:\/\//.test(s(t['external_url'], 500)) ? s(t['external_url'], 500) : null,
        ms(t['first_responded_at']),
        status === 'solved' || status === 'closed' ? (ms(t['solved_at']) ?? created) : null,
        created,
        ms(t['updated_at']) ?? created,
        groupId,
      ),
    ];
    const msgs = Array.isArray(t['messages']) ? (t['messages'] as Record<string, unknown>[]).slice(0, 500) : [];
    for (const m of msgs) {
      if (!m || typeof m !== 'object') continue;
      const body = truncate(s(m['body'], MAX_BODY), MAX_BODY);
      const type = ['agent', 'contact', 'system'].includes(m['author_type'] as string) ? (m['author_type'] as string) : 'system';
      stmts.push(
        ws.prepare(
          `INSERT INTO messages (workspace_id, id, ticket_id, author_type, author_id, author_name, public, body_text, body_html, email_message_id, created_at)
           VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?9, ?10)`,
          newId(),
          id,
          type,
          s(m['author_name'], 200) || null,
          m['public'] === false ? 0 : 1,
          body,
          textToHtml(body),
          /^<[^<>\s]{3,300}>$/.test(s(m['email_message_id'], 320)) ? s(m['email_message_id'], 320) : null,
          ms(m['created_at']) ?? created,
        ),
      );
      result.messages++;
    }
    for (const tag of normTags(Array.isArray(t['tags']) ? (t['tags'] as unknown[]).filter((x): x is string => typeof x === 'string') : [])) {
      stmts.push(ws.prepare('INSERT OR IGNORE INTO tags (workspace_id, name) VALUES (?1, ?2)', tag));
      stmts.push(ws.prepare('INSERT OR IGNORE INTO ticket_tags (workspace_id, ticket_id, tag) VALUES (?1, ?2, ?3)', id, tag));
    }
    // Logged time follows agents by email; entries for unknown agents can't be attributed and are skipped.
    for (const e of Array.isArray(t['time']) ? (t['time'] as Record<string, unknown>[]).slice(0, 200) : []) {
      const uid = userByEmail.get(s(e?.['agent_email'], 320).toLowerCase());
      const minutes = Number(e?.['minutes']);
      if (!uid || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_ENTRY_MINUTES) continue;
      stmts.push(
        ws.prepare(
          'INSERT INTO time_entries (workspace_id, id, ticket_id, user_id, minutes, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
          newId(),
          id,
          uid,
          minutes,
          s(e['note'], 200) || null,
          ms(e['created_at']) ?? created,
        ),
      );
    }
    stmts.push(auditStmt(ws, id, actor, 'import', `from #${Number(t['number']) || '?'}`));
    // D1 caps statements per batch; chunk long threads.
    for (let i = 0; i < stmts.length; i += 90) await ws.batch(stmts.slice(i, i + 90));
    // Field values by key; invalid values for the field type are skipped, not fatal.
    const fobj = t['fields'];
    if (fobj && typeof fobj === 'object' && !Array.isArray(fobj)) {
      const input: Record<string, unknown> = {};
      for (const f of defs) {
        const v = (fobj as Record<string, unknown>)[f.key];
        if (v !== undefined && !('error' in normalizeValue(f, v))) input[f.id] = v;
      }
      if (Object.keys(input).length) await saveFieldValues(ws, id, input, defs, null);
    }
    result.tickets++;
  }

  for (const m of Array.isArray(d['macros']) ? (d['macros'] as Record<string, unknown>[]).slice(0, 500) : []) {
    const name = s(m?.['name'], 80).trim();
    const body = s(m?.['body'], 10_000).trim();
    if (!name || !body) continue;
    await ws.run(
      'INSERT INTO macros (workspace_id, id, name, body, set_status, is_note, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)',
      newId(),
      name,
      body,
      isStatus(m['set_status'] as string) ? (m['set_status'] as string) : null,
      m['is_note'] ? 1 : 0,
      now(),
    );
    result.macros++;
  }

  for (const a of Array.isArray(d['articles']) ? (d['articles'] as Record<string, unknown>[]).slice(0, 1000) : []) {
    const title = s(a?.['title'], 200).trim();
    const body = s(a?.['body'], 50_000).trim();
    if (!title || !body) continue;
    const base = (s(a['slug'], 80).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'article').slice(0, 60);
    // Imported articles never replace existing ones: clash → suffixed slug.
    const taken = await ws.first('SELECT id FROM articles WHERE workspace_id = ?1 AND slug = ?2', base);
    await ws.run(
      'INSERT INTO articles (workspace_id, id, slug, title, body, category, published, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)',
      newId(),
      taken ? `${base}-${newId().slice(0, 6)}` : base,
      title,
      body,
      s(a['category'], 60) || null,
      a['published'] ? 1 : 0,
      now(),
    );
    result.articles++;
  }

  const contactsAfter = (await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?1'))?.n ?? 0;
  result.contacts = contactsAfter - contactsBefore;
  await auditStmt(ws, null, actor, 'workspace.import', `${result.tickets} tickets, ${result.contacts} contacts`).run();
  return result;
}
