import { auditStmt, type Actor } from './audit';
import type { Scoped } from './db';

// Custom ticket fields. Values are stored as text and validated against the
// field type on every write, whichever channel they come from.

export type FieldType = 'text' | 'number' | 'select';

export interface FieldRow {
  id: string;
  key: string;
  label: string;
  type: FieldType;
  options: string | null;
  public: number;
  position: number;
}

export const MAX_FIELDS = 30;
export const MAX_FIELD_VALUE = 500;

export function fieldOptions(f: FieldRow): string[] {
  if (f.type !== 'select' || !f.options) return [];
  try {
    const o = JSON.parse(f.options) as unknown;
    return Array.isArray(o) ? o.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function listFields(ws: Scoped, publicOnly = false): Promise<FieldRow[]> {
  return ws.all<FieldRow>(
    `SELECT id, key, label, type, options, public, position FROM custom_fields WHERE workspace_id = ?1 ${publicOnly ? 'AND public = 1' : ''} ORDER BY position, label LIMIT ${MAX_FIELDS}`,
  );
}

export async function fieldValues(ws: Scoped, ticketId: string): Promise<Record<string, string>> {
  const rows = await ws.all<{ field_id: string; value: string }>('SELECT field_id, value FROM ticket_field_values WHERE workspace_id = ?1 AND ticket_id = ?2', ticketId);
  return Object.fromEntries(rows.map((r) => [r.field_id, r.value]));
}

/** Normalises one value for its field; '' means "clear". Returns an error string if invalid. */
export function normalizeValue(f: FieldRow, raw: unknown): { value: string } | { error: string } {
  if (raw === null || raw === undefined) return { value: '' };
  const v = (typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw : '').trim();
  if (typeof raw !== 'string' && typeof raw !== 'number') return { error: `${f.label} must be a string` };
  if (!v) return { value: '' };
  if (v.length > MAX_FIELD_VALUE) return { error: `${f.label} is limited to ${MAX_FIELD_VALUE} characters` };
  if (f.type === 'number' && !/^-?\d+(\.\d+)?$/.test(v)) return { error: `${f.label} must be a number` };
  if (f.type === 'select' && !fieldOptions(f).includes(v)) return { error: `${f.label} must be one of: ${fieldOptions(f).join(', ')}` };
  return { value: v.replace(/[\r\n]+/g, ' ') };
}

/**
 * Validates and stores values keyed by field id. Unknown ids are ignored, so a
 * form or API call can never write another workspace's field.
 */
export async function saveFieldValues(
  ws: Scoped,
  ticketId: string,
  input: Record<string, unknown>,
  fields: FieldRow[],
  actor: Actor | null,
): Promise<string | null> {
  const current = await fieldValues(ws, ticketId);
  const stmts: D1PreparedStatement[] = [];
  const changed: string[] = [];
  for (const f of fields) {
    if (!(f.id in input)) continue;
    const r = normalizeValue(f, input[f.id]);
    if ('error' in r) return r.error;
    if ((current[f.id] ?? '') === r.value) continue;
    changed.push(`${f.label}: ${r.value || '—'}`);
    stmts.push(
      r.value
        ? ws.prepare(
            'INSERT INTO ticket_field_values (workspace_id, ticket_id, field_id, value) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (ticket_id, field_id) DO UPDATE SET value = excluded.value',
            ticketId,
            f.id,
            r.value,
          )
        : ws.prepare('DELETE FROM ticket_field_values WHERE workspace_id = ?1 AND ticket_id = ?2 AND field_id = ?3', ticketId, f.id),
    );
  }
  if (!stmts.length) return null;
  if (actor) stmts.push(auditStmt(ws, ticketId, actor, 'fields', changed.join('; ').slice(0, 500)));
  await ws.batch(stmts);
  return null;
}

/** API shape: { key: value } for the fields that have a value. */
export async function fieldsJson(ws: Scoped, ticketId: string, fields?: FieldRow[]): Promise<Record<string, string>> {
  const list = fields ?? (await listFields(ws));
  const values = await fieldValues(ws, ticketId);
  return Object.fromEntries(list.filter((f) => values[f.id]).map((f) => [f.key, values[f.id]!]));
}

/** Picks `field_<id>` entries from a parsed form body. */
export function fieldInputFromForm(body: Record<string, unknown>, fields: FieldRow[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = body[`field_${f.id}`];
    if (v !== undefined) out[f.id] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}

/** Maps an API `fields` object keyed by field key to field ids; unknown keys are reported. */
export function fieldInputFromApi(obj: unknown, fields: FieldRow[]): { input: Record<string, unknown> } | { error: string } {
  if (obj === undefined) return { input: {} };
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'fields must be an object of { key: value }' };
  const input: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const f = fields.find((x) => x.key === k);
    if (!f) return { error: `unknown field "${k.slice(0, 40)}"` };
    input[f.id] = v;
  }
  return { input };
}
