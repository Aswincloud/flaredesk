import { csatSummary, type CsatSummary } from './csat';
import type { Scoped } from './db';
import { localParts } from './hours';

// Reporting over a trailing window of days. Everything is computed from the
// tickets table in a few queries; durations are summarised in JS because
// SQLite has no median.

export const PERIODS = [7, 30, 90] as const;
const DAY = 24 * 3600 * 1000;
/** Cap on rows pulled into JS for duration stats; plenty for a free-tier helpdesk. */
const MAX_ROWS = 10_000;

export interface Durations {
  count: number;
  medianMin: number | null;
  avgMin: number | null;
}

export interface DayPoint {
  day: string; // YYYY-MM-DD (UTC)
  created: number;
  solved: number;
}

export interface AgentRow {
  id: string;
  name: string;
  assigned: number;
  solved: number;
  medianFirstResponseMin: number | null;
  csatGood: number;
  csatBad: number;
  timeMin: number;
}

export interface TagRow {
  tag: string;
  created: number;
  solved: number;
}

export interface Report {
  days: number;
  since: number;
  created: number;
  solved: number;
  backlog: number;
  firstResponse: Durations;
  resolution: Durations;
  /** % of tickets whose first response target was met, of those with a decided outcome. */
  slaFirstResponse: number | null;
  slaResolution: number | null;
  byDay: DayPoint[];
  byChannel: { channel: string; n: number }[];
  agents: AgentRow[];
  tags: TagRow[];
  /** Customer organizations by tickets created in the period. */
  orgs: { id: string; name: string; created: number; open: number }[];
  csat: CsatSummary;
  csatComments: { rating: string; comment: string; number: number; rated_at: number }[];
  /** Tickets created per [weekday 0=Sun][hour] in `heatTz`. */
  heat: number[][];
  heatTz: string;
}

export interface PeriodSummary {
  created: number;
  solved: number;
  frMedian: number | null;
  resMedian: number | null;
}

/**
 * The same headline numbers for the period before [since, at), so tiles can
 * show a trend. Two light queries rather than a second full report.
 */
export async function previousPeriod(ws: Scoped, days: number, at = Date.now(), groupId = ''): Promise<PeriodSummary> {
  const end = at - days * DAY;
  const start = end - days * DAY;
  const [created, solved] = await Promise.all([
    ws.all<{ created_at: number; first_responded_at: number | null }>(
      `SELECT created_at, first_responded_at FROM tickets WHERE workspace_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND (?4 = '' OR group_id = ?4) LIMIT ?5`,
      start,
      end,
      groupId,
      MAX_ROWS,
    ),
    ws.all<{ created_at: number; solved_at: number }>(
      `SELECT created_at, solved_at FROM tickets WHERE workspace_id = ?1 AND solved_at >= ?2 AND solved_at < ?3 AND (?4 = '' OR group_id = ?4) LIMIT ?5`,
      start,
      end,
      groupId,
      MAX_ROWS,
    ),
  ]);
  const mins = (a: number, b: number) => Math.max(0, Math.round((b - a) / 60000));
  return {
    created: created.length,
    solved: solved.length,
    frMedian: summarise(created.filter((r) => r.first_responded_at).map((r) => mins(r.created_at, r.first_responded_at!))).medianMin,
    resMedian: summarise(solved.map((r) => mins(r.created_at, r.solved_at))).medianMin,
  };
}

/** "+12%" / "−8%" against the previous period, or null when there's nothing to compare. */
export function trend(now: number | null, before: number | null): { text: string; dir: 'up' | 'down' | 'flat' } | null {
  if (now === null || before === null || before === 0) return null;
  const p = Math.round(((now - before) / before) * 100);
  if (p === 0) return { text: '±0%', dir: 'flat' };
  return { text: `${p > 0 ? '+' : '−'}${Math.abs(p)}%`, dir: p > 0 ? 'up' : 'down' };
}

export function summarise(minutes: number[]): Durations {
  if (!minutes.length) return { count: 0, medianMin: null, avgMin: null };
  const s = [...minutes].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return { count: s.length, medianMin: Math.round(median), avgMin: Math.round(s.reduce((a, b) => a + b, 0) / s.length) };
}

export function fmtDuration(min: number | null): string {
  if (min === null) return '—';
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.round((min / 60) * 10) / 10}h`;
  return `${Math.round((min / 1440) * 10) / 10}d`;
}

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface Row {
  id: string;
  assignee_id: string | null;
  channel: string;
  created_at: number;
  first_responded_at: number | null;
  first_response_due_at: number | null;
  resolution_due_at: number | null;
  sla_paused_at?: number | null;
  solved_at: number | null;
}

export async function buildReport(ws: Scoped, days: number, at = Date.now(), tz = 'UTC', groupId = ''): Promise<Report> {
  const since = at - days * DAY;
  const g = groupId;
  const [createdRows, solvedRows, backlog, members, tagRows, csatByAgent, comments, csat, timeByAgent, orgRows] = await Promise.all([
    ws.all<Row>(
      `SELECT id, assignee_id, channel, created_at, first_responded_at, first_response_due_at, resolution_due_at, solved_at, sla_paused_at
       FROM tickets WHERE workspace_id = ?1 AND created_at >= ?2 AND (?4 = '' OR group_id = ?4) ORDER BY created_at DESC LIMIT ?3`,
      since,
      MAX_ROWS,
      g,
    ),
    ws.all<Row>(
      `SELECT id, assignee_id, channel, created_at, first_responded_at, first_response_due_at, resolution_due_at, solved_at, sla_paused_at
       FROM tickets WHERE workspace_id = ?1 AND solved_at >= ?2 AND (?4 = '' OR group_id = ?4) ORDER BY solved_at DESC LIMIT ?3`,
      since,
      MAX_ROWS,
      g,
    ),
    ws.first<{ n: number }>("SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND status IN ('new','open','pending','on_hold') AND (?2 = '' OR group_id = ?2)", g),
    ws.all<{ id: string; name: string }>('SELECT u.id, u.name FROM memberships m JOIN users u ON u.id = m.user_id AND u.workspace_id = m.workspace_id WHERE m.workspace_id = ?1 ORDER BY u.name'),
    ws.all<{ tag: string; created: number; solved: number }>(
      `SELECT tt.tag, SUM(t.created_at >= ?2) AS created, SUM(t.solved_at >= ?2) AS solved
       FROM ticket_tags tt JOIN tickets t ON t.workspace_id = tt.workspace_id AND t.id = tt.ticket_id
       WHERE tt.workspace_id = ?1 AND (t.created_at >= ?2 OR t.solved_at >= ?2) AND (?3 = '' OR t.group_id = ?3)
       GROUP BY tt.tag ORDER BY created DESC, tt.tag LIMIT 20`,
      since,
      g,
    ),
    ws.all<{ assignee_id: string; good: number; bad: number }>(
      `SELECT c.assignee_id, SUM(c.rating = 'good') AS good, SUM(c.rating = 'bad') AS bad FROM csat_ratings c
       JOIN tickets t ON t.workspace_id = c.workspace_id AND t.id = c.ticket_id
       WHERE c.workspace_id = ?1 AND c.rated_at >= ?2 AND c.assignee_id IS NOT NULL AND (?3 = '' OR t.group_id = ?3) GROUP BY c.assignee_id`,
      since,
      g,
    ),
    ws.all<{ rating: string; comment: string; number: number; rated_at: number }>(
      `SELECT c.rating, c.comment, t.number, c.rated_at FROM csat_ratings c JOIN tickets t ON t.workspace_id = c.workspace_id AND t.id = c.ticket_id
       WHERE c.workspace_id = ?1 AND c.rated_at >= ?2 AND c.comment IS NOT NULL AND (?3 = '' OR t.group_id = ?3) ORDER BY c.rated_at DESC LIMIT 10`,
      since,
      g,
    ),
    csatSummary(ws, since, g),
    ws.all<{ user_id: string; minutes: number }>(
      `SELECT e.user_id, SUM(e.minutes) AS minutes FROM time_entries e
       JOIN tickets t ON t.workspace_id = e.workspace_id AND t.id = e.ticket_id
       WHERE e.workspace_id = ?1 AND e.created_at >= ?2 AND (?3 = '' OR t.group_id = ?3) GROUP BY e.user_id`,
      since,
      g,
    ),
    ws.all<{ id: string; name: string; created: number; open: number }>(
      `SELECT o.id, o.name, COUNT(*) AS created, SUM(t.status IN ('new','open','pending','on_hold')) AS open
       FROM tickets t
       JOIN contacts c ON c.workspace_id = t.workspace_id AND c.id = t.contact_id
       JOIN organizations o ON o.workspace_id = c.workspace_id AND o.id = c.organization_id
       WHERE t.workspace_id = ?1 AND t.created_at >= ?2 AND (?3 = '' OR t.group_id = ?3)
       GROUP BY o.id ORDER BY created DESC, o.name LIMIT 10`,
      since,
      g,
    ),
  ]);

  const mins = (a: number, b: number) => Math.max(0, Math.round((b - a) / 60000));
  const fr = createdRows.filter((r) => r.first_responded_at).map((r) => mins(r.created_at, r.first_responded_at!));
  const res = solvedRows.map((r) => mins(r.created_at, r.solved_at!));

  // SLA: met / (met + missed); tickets still inside their window are undecided.
  let frMet = 0;
  let frMissed = 0;
  let resMet = 0;
  let resMissed = 0;
  for (const r of createdRows) {
    if (r.first_response_due_at) {
      if (r.first_responded_at) r.first_responded_at <= r.first_response_due_at ? frMet++ : frMissed++;
      else if (r.first_response_due_at < at) frMissed++;
    }
    if (r.resolution_due_at) {
      if (r.solved_at) r.solved_at <= r.resolution_due_at ? resMet++ : resMissed++;
      else if (r.resolution_due_at < at && !r.sla_paused_at) resMissed++;
    }
  }
  const pct = (met: number, missed: number) => (met + missed ? Math.round((met / (met + missed)) * 100) : null);

  const byDay = new Map<string, DayPoint>();
  // `since` is `days` × 24h before `at`, which reaches into one more UTC date
  // than `days`: include that partial first day so the chart adds up to the totals.
  for (let i = days; i >= 0; i--) {
    const k = dayKey(at - i * DAY);
    byDay.set(k, { day: k, created: 0, solved: 0 });
  }
  for (const r of createdRows) {
    const p = byDay.get(dayKey(r.created_at));
    if (p) p.created++;
  }
  for (const r of solvedRows) {
    const p = byDay.get(dayKey(r.solved_at!));
    if (p) p.solved++;
  }

  const channels = new Map<string, number>();
  for (const r of createdRows) channels.set(r.channel, (channels.get(r.channel) ?? 0) + 1);

  const agents: AgentRow[] = members.map((m) => {
    const c = csatByAgent.find((x) => x.assignee_id === m.id);
    return {
      id: m.id,
      name: m.name,
      assigned: createdRows.filter((r) => r.assignee_id === m.id).length,
      solved: solvedRows.filter((r) => r.assignee_id === m.id).length,
      medianFirstResponseMin: summarise(createdRows.filter((r) => r.assignee_id === m.id && r.first_responded_at).map((r) => mins(r.created_at, r.first_responded_at!))).medianMin,
      csatGood: c?.good ?? 0,
      csatBad: c?.bad ?? 0,
      timeMin: timeByAgent.find((x) => x.user_id === m.id)?.minutes ?? 0,
    };
  });

  return {
    days,
    since,
    created: createdRows.length,
    solved: solvedRows.length,
    backlog: backlog?.n ?? 0,
    firstResponse: summarise(fr),
    resolution: summarise(res),
    slaFirstResponse: pct(frMet, frMissed),
    slaResolution: pct(resMet, resMissed),
    byDay: [...byDay.values()],
    byChannel: [...channels].map(([channel, n]) => ({ channel, n })).sort((a, b) => b.n - a.n),
    heat: heatmap(createdRows.map((r) => r.created_at), tz),
    heatTz: tz,
    agents,
    tags: tagRows.map((t) => ({ tag: t.tag, created: t.created ?? 0, solved: t.solved ?? 0 })),
    orgs: orgRows.map((o) => ({ ...o, open: o.open ?? 0 })),
    csat,
    csatComments: comments,
  };
}

/** Arrival counts by local weekday and hour, for staffing decisions. */
export function heatmap(times: number[], tz: string): number[][] {
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const ms of times) {
    const { weekday, minute } = localParts(ms, tz);
    if (weekday >= 0) grid[weekday]![Math.floor(minute / 60) % 24]!++;
  }
  return grid;
}

/** CSV cell: quoted, and formula-leading characters neutralised so spreadsheets don't execute them. */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

export async function ticketsCsv(ws: Scoped, days: number, at = Date.now(), groupId = ''): Promise<string> {
  const rows = await ws.all<Record<string, string | number | null>>(
    `SELECT t.id, t.number, t.subject, t.status, t.priority, t.channel, c.email AS requester, u.name AS assignee, g.name AS grp,
       (SELECT GROUP_CONCAT(tag, ' ') FROM ticket_tags tt WHERE tt.workspace_id = t.workspace_id AND tt.ticket_id = t.id) AS tags,
       t.created_at, t.first_responded_at, t.solved_at, t.sla_breached_at,
       (SELECT rating FROM csat_ratings r WHERE r.workspace_id = t.workspace_id AND r.ticket_id = t.id) AS csat
     FROM tickets t
     LEFT JOIN contacts c ON c.workspace_id = t.workspace_id AND c.id = t.contact_id
     LEFT JOIN users u ON u.workspace_id = t.workspace_id AND u.id = t.assignee_id
     LEFT JOIN groups g ON g.workspace_id = t.workspace_id AND g.id = t.group_id
     WHERE t.workspace_id = ?1 AND t.created_at >= ?2 AND (?4 = '' OR t.group_id = ?4) ORDER BY t.number LIMIT ?3`,
    at - days * DAY,
    MAX_ROWS,
    groupId,
  );
  // One column per custom field, filled from a single query.
  const fields = await ws.all<{ id: string; key: string }>('SELECT id, key FROM custom_fields WHERE workspace_id = ?1 ORDER BY position, label');
  const values = fields.length
    ? await ws.all<{ ticket_id: string; field_id: string; value: string }>(
        `SELECT v.ticket_id, v.field_id, v.value FROM ticket_field_values v JOIN tickets t ON t.workspace_id = v.workspace_id AND t.id = v.ticket_id
         WHERE v.workspace_id = ?1 AND t.created_at >= ?2`,
        at - days * DAY,
      )
    : [];
  const byTicket = new Map<string, Map<string, string>>();
  for (const v of values) {
    if (!byTicket.has(v.ticket_id)) byTicket.set(v.ticket_id, new Map());
    byTicket.get(v.ticket_id)!.set(v.field_id, v.value);
  }
  const iso = (v: unknown) => (typeof v === 'number' ? new Date(v).toISOString() : '');
  const mins = (a: unknown, b: unknown) => (typeof a === 'number' && typeof b === 'number' ? Math.round((b - a) / 60000) : '');
  const header = [
    'number',
    'subject',
    'status',
    'priority',
    'channel',
    'requester',
    'assignee',
    'group',
    'tags',
    'created_at',
    'first_response_minutes',
    'resolution_minutes',
    'sla_breached',
    'csat',
    ...fields.map((f) => `field_${f.key}`),
  ];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r['number'],
        r['subject'],
        r['status'],
        r['priority'],
        r['channel'],
        r['requester'],
        r['assignee'],
        r['grp'],
        r['tags'],
        iso(r['created_at']),
        mins(r['created_at'], r['first_responded_at']),
        mins(r['created_at'], r['solved_at']),
        r['sla_breached_at'] ? 'yes' : 'no',
        r['csat'],
        ...fields.map((f) => byTicket.get(String(r['id']))?.get(f.id) ?? ''),
      ]
        .map((v) => csvCell(v as string | number | null))
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}
