// Minimal RFC 4180 CSV parsing for imports: quoted fields, escaped quotes
// (""), commas and newlines inside quotes, CRLF or LF line endings.

export function parseCsv(text: string, maxRows = 5000): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
      if (rows.length > maxRows) break;
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows.slice(0, maxRows + 1);
}

/** Header names we understand, with common spellings from other helpdesks' exports. */
const ALIASES: Record<string, string[]> = {
  subject: ['subject', 'title', 'summary'],
  body: ['body', 'description', 'message', 'content', 'text'],
  requester_email: ['requester_email', 'requester', 'email', 'customer email', 'requester email', 'from'],
  requester_name: ['requester_name', 'name', 'customer', 'customer name', 'requester name'],
  status: ['status', 'state'],
  priority: ['priority'],
  tags: ['tags', 'labels'],
  created_at: ['created_at', 'created', 'created at', 'date', 'opened'],
};

const STATUS_MAP: Record<string, string> = { new: 'new', open: 'open', pending: 'pending', hold: 'on_hold', 'on hold': 'on_hold', on_hold: 'on_hold', solved: 'solved', resolved: 'solved', closed: 'closed' };

/**
 * Turns a CSV ticket export into a flaredesk-export v1 document so the regular
 * import does the validation and writing. Returns an error string when the
 * file has no usable header.
 */
export function csvToExport(text: string): { format: string; version: number; tickets: Record<string, unknown>[] } | string {
  const rows = parseCsv(text);
  if (rows.length < 2) return 'The CSV needs a header row and at least one ticket.';
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const col = (key: string) => header.findIndex((h) => ALIASES[key]!.includes(h));
  const idx = Object.fromEntries(Object.keys(ALIASES).map((k) => [k, col(k)]));
  if (idx['subject']! < 0 || idx['requester_email']! < 0) return 'The CSV needs at least "subject" and "requester_email" (or "email") columns.';
  const get = (r: string[], k: string) => (idx[k]! >= 0 ? (r[idx[k]!] ?? '').trim() : '');
  const tickets = rows.slice(1).map((r) => {
    const created = Date.parse(get(r, 'created_at'));
    const createdIso = Number.isFinite(created) ? new Date(created).toISOString() : undefined;
    const body = get(r, 'body');
    return {
      subject: get(r, 'subject'),
      status: STATUS_MAP[get(r, 'status').toLowerCase()] ?? 'open',
      priority: get(r, 'priority').toLowerCase(),
      channel: 'api',
      requester_email: get(r, 'requester_email'),
      tags: get(r, 'tags')
        .split(/[,;|]/)
        .map((t) => t.trim())
        .filter(Boolean),
      ...(createdIso ? { created_at: createdIso } : {}),
      messages: body ? [{ author_type: 'contact', author_name: get(r, 'requester_name') || null, public: true, body, ...(createdIso ? { created_at: createdIso } : {}) }] : [],
    };
  });
  const contacts = rows.slice(1).map((r) => ({ email: get(r, 'requester_email'), name: get(r, 'requester_name') || null }));
  return { format: 'flaredesk-export', version: 1, contacts, tickets } as never;
}
