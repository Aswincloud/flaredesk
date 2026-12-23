import type { Scoped } from './db';
import { isPriority, isStatus, type TicketRow } from './tickets';

export const PAGE_SIZE = 25;
export const MAX_PAGE = 1000;

export interface TicketFilter {
  status?: string; // a status, 'active' (default), or 'all'
  assignee?: string; // user id, 'me', 'none' or ''
  priority?: string;
  group?: string;
  tag?: string;
  q?: string;
  sort?: string; // updated | created | priority | due
  dir?: string; // asc | desc
  page?: number;
}

export interface ListRow extends TicketRow {
  contact_email: string | null;
  contact_name: string | null;
  assignee_name: string | null;
  /** Author type of the latest message ('contact' = waiting on us). */
  last_author: string | null;
  last_snippet: string | null;
  /** 1 when the requester wrote since this agent last opened the ticket. */
  unread: number;
}

const SORTS: Record<string, string> = {
  updated: 't.updated_at',
  created: 't.created_at',
  number: 't.number',
  priority: "CASE t.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END",
  // Earliest relevant SLA target; tickets without one sort last.
  due: 'COALESCE(CASE WHEN t.first_responded_at IS NULL THEN t.first_response_due_at END, t.resolution_due_at, 9e15)',
};

export function normalizeFilter(q: Record<string, string | undefined>): Required<TicketFilter> {
  const page = Math.min(Math.max(parseInt(q['page'] ?? '1', 10) || 1, 1), MAX_PAGE);
  const status = q['status'] && (isStatus(q['status']) || q['status'] === 'all') ? q['status'] : 'active';
  return {
    status,
    assignee: (q['assignee'] ?? '').slice(0, 64),
    priority: isPriority(q['priority']) ? q['priority']! : '',
    group: /^[0-9a-f-]{36}$/.test(q['group'] ?? '') ? q['group']! : '',
    tag: (q['tag'] ?? '').trim().toLowerCase().slice(0, 30),
    q: (q['q'] ?? '').trim().slice(0, 200),
    sort: q['sort'] && Object.hasOwn(SORTS, q['sort']) ? q['sort'] : 'updated',
    dir: q['dir'] === 'asc' ? 'asc' : 'desc',
    page,
  };
}

export interface QueryOps {
  text: string;
  status?: string;
  priority?: string;
  tag?: string;
  assignee?: 'me' | 'none';
  from?: string;
  overdue?: boolean;
}

/**
 * Pulls search operators out of the search text: `status:open`,
 * `priority:high`, `tag:billing`, `from:alice@x.com` (or a domain),
 * `is:unassigned`, `is:mine`, `assignee:me`. Unknown `key:value` pairs stay
 * in the free text. Operators override the dropdown filters.
 */
export function parseQuery(q: string): QueryOps {
  const ops: QueryOps = { text: '' };
  const rest: string[] = [];
  for (const token of q.split(/\s+/).filter(Boolean)) {
    const m = /^(status|priority|tag|from|is|assignee):(.+)$/i.exec(token);
    const key = m?.[1]!.toLowerCase();
    const v = m?.[2]!.toLowerCase() ?? '';
    if (key === 'status' && (isStatus(v) || v === 'all' || v === 'active')) ops.status = v;
    else if (key === 'priority' && isPriority(v)) ops.priority = v;
    else if (key === 'tag') ops.tag = v.slice(0, 30);
    else if (key === 'from') ops.from = v.slice(0, 100);
    else if ((key === 'is' && v === 'unassigned') || (key === 'assignee' && v === 'none')) ops.assignee = 'none';
    else if ((key === 'is' && v === 'mine') || (key === 'assignee' && v === 'me')) ops.assignee = 'me';
    else if (key === 'is' && v === 'overdue') ops.overdue = true;
    else rest.push(token);
  }
  ops.text = rest.join(' ');
  return ops;
}

/**
 * Canonical query string for a filter (defaults and page omitted), so the same
 * filter always serialises the same way — saved views compare by this string.
 */
export function filterQuery(f: Required<TicketFilter>, over: Partial<TicketFilter> = {}): string {
  const merged = { ...f, ...over };
  const p = new URLSearchParams();
  for (const k of ['q', 'status', 'assignee', 'group', 'priority', 'tag', 'sort', 'dir', 'page'] as const) {
    const v = merged[k];
    if (v === '' || v === undefined) continue;
    if (k === 'page' && v === 1) continue;
    if (k === 'status' && v === 'active') continue;
    if (k === 'sort' && v === 'updated') continue;
    if (k === 'dir' && v === 'desc') continue;
    p.set(k, String(v));
  }
  return p.toString();
}

/**
 * Turns free text into a safe FTS5 query: each word becomes a quoted prefix
 * term, all ANDed. Quoting means user input can never use FTS operators
 * (NEAR, column filters, parentheses) or cause a syntax error.
 */
export function ftsQuery(q: string): string {
  const words = q
    .split(/\s+/)
    .map((w) => w.replace(/["*^:()]/g, '').trim())
    .filter((w) => /[\p{L}\p{N}]/u.test(w))
    .slice(0, 8);
  return words.map((w) => `"${w}"*`).join(' ');
}

export interface QueueCounts {
  active: number;
  mine: number;
  unassigned: number;
  overdue: number;
}

/** Counts for the quick views above the list, in one indexed pass over open tickets. */
export async function queueCounts(ws: Scoped, me: string, at = Date.now()): Promise<QueueCounts> {
  const r = await ws.first<QueueCounts>(
    `SELECT COUNT(*) AS active,
       COALESCE(SUM(assignee_id = ?2), 0) AS mine,
       COALESCE(SUM(assignee_id IS NULL), 0) AS unassigned,
       COALESCE(SUM((first_responded_at IS NULL AND first_response_due_at < ?3) OR (resolution_due_at < ?3 AND sla_paused_at IS NULL)), 0) AS overdue
     FROM tickets WHERE workspace_id = ?1 AND status IN ('new','open','pending','on_hold')`,
    me,
    at,
  );
  return r ?? { active: 0, mine: 0, unassigned: 0, overdue: 0 };
}

/**
 * SQL for "column contains the bound text", ASCII case-insensitive like LIKE.
 * Not LIKE itself: D1 refuses LIKE patterns longer than 50 bytes ("pattern
 * too complex"), which a pasted subject or a long email address exceeds, and
 * instr() needs no wildcard escaping.
 */
export function containsSql(column: string, param: string): string {
  return `instr(lower(${column}), lower(${param})) > 0`;
}

export async function listTickets(ws: Scoped, filter: Required<TicketFilter>, me: string, pageSize = PAGE_SIZE): Promise<{ rows: ListRow[]; hasMore: boolean }> {
  const ops = parseQuery(filter.q);
  const f: Required<TicketFilter> = {
    ...filter,
    q: ops.text,
    status: ops.status ?? filter.status,
    priority: ops.priority ?? filter.priority,
    tag: ops.tag ?? filter.tag,
    assignee: ops.assignee ?? filter.assignee,
  };
  const where = ['t.workspace_id = ?1'];
  const params: (string | number)[] = [];
  const p = (v: string | number) => {
    params.push(v);
    return `?${params.length + 1}`;
  };
  if (f.status === 'active') where.push("t.status IN ('new','open','pending','on_hold')");
  else if (f.status !== 'all') where.push(`t.status = ${p(f.status)}`);
  if (f.assignee === 'me') where.push(`t.assignee_id = ${p(me)}`);
  else if (f.assignee === 'none') where.push('t.assignee_id IS NULL');
  else if (f.assignee) where.push(`t.assignee_id = ${p(f.assignee)}`);
  if (f.priority) where.push(`t.priority = ${p(f.priority)}`);
  if (f.group) where.push(`t.group_id = ${p(f.group)}`);
  if (ops.overdue) {
    where.push(
      `t.status NOT IN ('solved','closed') AND ((t.first_responded_at IS NULL AND t.first_response_due_at < ${p(Date.now())}) OR (t.resolution_due_at < ${p(Date.now())} AND t.sla_paused_at IS NULL))`,
    );
  }
  if (ops.from) {
    // from:alice@x.com matches the address; from:x.com (or @x.com) the whole domain.
    const v = ops.from.replace(/^@/, '');
    if (v.includes('@')) where.push(`c.email = ${p(v)}`);
    else {
      // Suffix match without LIKE (see containsSql).
      const suffix = p('@' + v);
      where.push(`substr(c.email, -length(${suffix})) = ${suffix}`);
    }
  }
  if (f.tag) where.push(`EXISTS (SELECT 1 FROM ticket_tags tt WHERE tt.workspace_id = t.workspace_id AND tt.ticket_id = t.id AND tt.tag = ${p(f.tag)})`);
  if (f.q) {
    const num = /^#?(\d{1,9})$/.exec(f.q);
    const term = p(f.q);
    const conds = [containsSql('t.subject', term), containsSql('c.email', term), containsSql('c.name', term)];
    const fts = ftsQuery(f.q);
    if (fts) {
      // FTS5 finds matching rowids across the install; the join back to
      // messages re-applies the workspace scope.
      conds.push(
        `EXISTS (SELECT 1 FROM messages m WHERE m.workspace_id = t.workspace_id AND m.ticket_id = t.id AND m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${p(fts)}))`,
      );
    }
    if (num) conds.push(`t.number = ${p(Number(num[1]))}`);
    where.push(`(${conds.join(' OR ')})`);
  }
  const order = `${SORTS[f.sort]} ${f.dir === 'asc' ? 'ASC' : 'DESC'}, t.number DESC`;
  // Latest message (public or note) for the preview line; uses messages_ticket index.
  // "Waiting on us" looks at public messages only: an internal note doesn't answer the customer.
  const last = (col: string, publicOnly: boolean) =>
    `(SELECT ${col} FROM messages lm WHERE lm.workspace_id = t.workspace_id AND lm.ticket_id = t.id AND lm.author_type != 'system'${publicOnly ? ' AND lm.public = 1' : ''} ORDER BY lm.created_at DESC, lm.rowid DESC LIMIT 1)`;
  const meParam = p(me);
  const sql = `SELECT t.*, c.email AS contact_email, c.name AS contact_name, u.name AS assignee_name,
      ${last('author_type', true)} AS last_author, ${last('substr(body_text, 1, 140)', false)} AS last_snippet,
      COALESCE((SELECT MAX(cm.created_at) FROM messages cm WHERE cm.workspace_id = t.workspace_id AND cm.ticket_id = t.id AND cm.author_type = 'contact')
        > COALESCE((SELECT r.seen_at FROM ticket_reads r WHERE r.workspace_id = t.workspace_id AND r.ticket_id = t.id AND r.user_id = ${meParam}), 0), 0) AS unread
    FROM tickets t
    LEFT JOIN contacts c ON c.id = t.contact_id AND c.workspace_id = t.workspace_id
    LEFT JOIN users u ON u.id = t.assignee_id AND u.workspace_id = t.workspace_id
    WHERE ${where.join(' AND ')}
    ORDER BY ${order}
    LIMIT ${p(pageSize + 1)} OFFSET ${p((f.page - 1) * pageSize)}`;
  const rows = await ws.all<ListRow>(sql, ...params);
  return { rows: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}
