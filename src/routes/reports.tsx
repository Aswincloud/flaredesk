import { Hono } from 'hono';
import type { AuthInfo, HonoEnv } from '../lib/context';
import { buildReport, fmtDuration, PERIODS, previousPeriod, ticketsCsv, trend, type PeriodSummary, type Report } from '../lib/reports';
import { requireAgent } from '../lib/session';
import { parseSchedule } from '../lib/hours';
import { listGroups, type GroupRow } from '../lib/groups';
import { Layout } from '../views/layout';
import { fmtMinutes } from '../lib/timetrack';

export const reports = new Hono<HonoEnv>();
reports.use('/reports', requireAgent);
reports.use('/reports/*', requireAgent);

function periodOf(q: string | undefined): number {
  const n = Number(q);
  return (PERIODS as readonly number[]).includes(n) ? n : 30;
}

/**
 * `good` says which direction is an improvement (more solved = up, slower
 * responses = down), so the colour means better/worse, not bigger/smaller.
 */
function Stat({ label, value, hint, delta, good }: { label: string; value: string; hint?: string; delta?: ReturnType<typeof trend>; good?: 'up' | 'down' }) {
  const tone = !delta || delta.dir === 'flat' || !good ? 'neutral' : delta.dir === good ? 'better' : 'worse';
  return (
    <div class="stat">
      <div class="stat-label">{label}</div>
      <div class="stat-value">{value}</div>
      {delta ? (
        <div class={`stat-trend ${tone}`}>
          {delta.dir === 'up' ? '▲' : delta.dir === 'down' ? '▼' : '•'} {delta.text} <span class="muted">vs previous period</span>
        </div>
      ) : null}
      {hint ? <div class="stat-hint">{hint}</div> : null}
    </div>
  );
}

const pct = (n: number | null) => (n === null ? '—' : `${n}%`);

/** Single-series bar chart of tickets created per day; the table below carries the same data. */
function VolumeChart({ r }: { r: Report }) {
  const max = Math.max(1, ...r.byDay.map((d) => d.created));
  return (
    <figure class="chart" aria-label={`Tickets created per day, last ${r.days} days`}>
      {/* SVG geometry lives in attributes, which the CSP (no inline styles) allows. */}
      <svg class="bars" viewBox={`0 0 ${r.byDay.length * 10} 100`} preserveAspectRatio="none" aria-hidden="true">
        {r.byDay.map((d, i) => {
          const h = (d.created / max) * 100;
          return (
            <g>
              <rect class="bar-hit" x={i * 10} y={0} width={10} height={100}>
                <title>{`${d.day}: ${d.created} created, ${d.solved} solved`}</title>
              </rect>
              {h > 0 ? <rect class="bar" x={i * 10 + 1} y={100 - h} width={8} height={h} rx={1.5} /> : null}
            </g>
          );
        })}
      </svg>
      <div class="chart-axis small muted">
        <span>{r.byDay[0]?.day}</span>
        <span>max {max}/day</span>
        <span>{r.byDay[r.byDay.length - 1]?.day}</span>
      </div>
      <details class="small">
        <summary>Show as table</summary>
        <table class="list">
          <thead>
            <tr>
              <th>Day (UTC)</th>
              <th>Created</th>
              <th>Solved</th>
            </tr>
          </thead>
          <tbody>
            {r.byDay.map((d) => (
              <tr>
                <td>{d.day}</td>
                <td>{d.created}</td>
                <td>{d.solved}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Weekday x hour heatmap. Sequential encoding: one hue (the accent) from light
 * to dark in five steps; empty cells stay neutral. Cells carry <title> tooltips
 * and the same numbers are available as a table.
 */
function Heatmap({ r }: { r: Report }) {
  const max = Math.max(0, ...r.heat.flat());
  const step = (n: number) => (n === 0 || max === 0 ? 0 : Math.min(5, Math.ceil((n / max) * 5)));
  const order = [1, 2, 3, 4, 5, 6, 0];
  const cw = 14;
  const ch = 14;
  const left = 30;
  const top = 14;
  return (
    <figure class="chart" aria-label={`Tickets created by weekday and hour (${r.heatTz})`}>
      <svg class="heat" viewBox={`0 0 ${left + 24 * cw} ${top + 7 * ch}`} aria-hidden="true">
        {[0, 6, 12, 18].map((h) => (
          <text x={left + h * cw} y={10} class="heat-label">
            {String(h).padStart(2, '0')}
          </text>
        ))}
        {order.map((d, row) => (
          <g>
            <text x={0} y={top + row * ch + 10} class="heat-label">
              {DAYS[d]}
            </text>
            {r.heat[d]!.map((n, h) => (
              <rect class={`heat-cell h${step(n)}`} x={left + h * cw + 1} y={top + row * ch + 1} width={cw - 2} height={ch - 2} rx={2}>
                <title>{`${DAYS[d]} ${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59: ${n} ${n === 1 ? 'ticket' : 'tickets'}`}</title>
              </rect>
            ))}
          </g>
        ))}
      </svg>
      <div class="heat-legend small muted" aria-hidden="true">
        fewer {[1, 2, 3, 4, 5].map((i) => <span class={`heat-swatch h${i}`}></span>)} more · {r.heatTz}
      </div>
      <details class="small">
        <summary>Show as table</summary>
        <table class="list">
          <thead>
            <tr>
              <th>Day</th>
              {Array.from({ length: 24 }, (_, h) => (
                <th>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {order.map((d) => (
              <tr>
                <td>{DAYS[d]}</td>
                {r.heat[d]!.map((n) => (
                  <td>{n}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

function ReportsPage({ auth, csrf, r, prev, groups, group }: { auth: AuthInfo; csrf: string; r: Report; prev: PeriodSummary; groups: GroupRow[]; group: string }) {
  const q = (days: number) => `/reports?days=${days}${group ? `&group=${group}` : ''}`;
  return (
    <Layout title="Reports" csrf={csrf} auth={auth} nav="reports">
      <div class="page-head">
        <h1>Reports</h1>
        <div class="row-tight">
          <nav class="quick" aria-label="Period">
            {PERIODS.map((d) => (
              <a href={q(d)} class={r.days === d ? 'active' : ''} aria-current={r.days === d ? 'page' : undefined}>
                {d} days
              </a>
            ))}
          </nav>
          {groups.length ? (
            <form method="get" action="/reports" class="inline">
              <input type="hidden" name="days" value={String(r.days)} />
              <label>
                <span class="sr-only">Group</span>
                <select name="group" data-autosubmit="1">
                  <option value="">All groups</option>
                  {groups.map((g) => (
                    <option value={g.id} selected={g.id === group}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>
              <noscript>
                <button type="submit" class="secondary">
                  Apply
                </button>
              </noscript>
            </form>
          ) : null}
          <a class="button secondary" href={`/reports/tickets.csv?days=${r.days}${group ? `&group=${group}` : ''}`} download>
            Export CSV
          </a>
        </div>
      </div>
      <section class="stats">
        <Stat label="Created" value={String(r.created)} delta={trend(r.created, prev.created)} />
        <Stat label="Solved" value={String(r.solved)} delta={trend(r.solved, prev.solved)} good="up" />
        <Stat label="Open backlog" value={String(r.backlog)} hint="right now" />
        <Stat label="First response" value={fmtDuration(r.firstResponse.medianMin)} hint={`median · avg ${fmtDuration(r.firstResponse.avgMin)}`} delta={trend(r.firstResponse.medianMin, prev.frMedian)} good="down" />
        <Stat label="Resolution" value={fmtDuration(r.resolution.medianMin)} hint={`median · avg ${fmtDuration(r.resolution.avgMin)}`} delta={trend(r.resolution.medianMin, prev.resMedian)} good="down" />
        <Stat label="SLA met" value={pct(r.slaFirstResponse)} hint={`first response · resolution ${pct(r.slaResolution)}`} />
        <Stat label="CSAT" value={pct(r.csat.score)} hint={`${r.csat.good} good · ${r.csat.bad} bad · ${r.csat.sent} sent`} />
      </section>
      <section class="card">
        <h2>Tickets created per day</h2>
        <VolumeChart r={r} />
      </section>
      <section class="card">
        <h2>When tickets arrive</h2>
        <Heatmap r={r} />
      </section>
      <div class="report-grid">
        <section class="card">
          <h2>By agent</h2>
          <table class="list">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Assigned</th>
                <th>Solved</th>
                <th>1st response</th>
                <th>CSAT</th>
                <th>Time logged</th>
              </tr>
            </thead>
            <tbody>
              {r.agents.map((a) => (
                <tr>
                  <td>{a.name}</td>
                  <td>{a.assigned}</td>
                  <td>{a.solved}</td>
                  <td>{fmtDuration(a.medianFirstResponseMin)}</td>
                  <td>{a.csatGood + a.csatBad ? `${Math.round((a.csatGood / (a.csatGood + a.csatBad)) * 100)}%` : '—'}</td>
                  <td>{a.timeMin ? fmtMinutes(a.timeMin) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        {r.orgs.length ? (
          <section class="card">
            <h2>Top organizations</h2>
            <table class="list">
              <thead>
                <tr>
                  <th>Organization</th>
                  <th>Created</th>
                  <th>Still open</th>
                </tr>
              </thead>
              <tbody>
                {r.orgs.map((o) => (
                  <tr>
                    <td>
                      <a href={`/contacts/orgs/${o.id}`}>{o.name}</a>
                    </td>
                    <td>{o.created}</td>
                    <td>{o.open}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}
        <section class="card">
          <h2>By tag</h2>
          {r.tags.length ? (
            <table class="list">
              <thead>
                <tr>
                  <th>Tag</th>
                  <th>Created</th>
                  <th>Solved</th>
                </tr>
              </thead>
              <tbody>
                {r.tags.map((t) => (
                  <tr>
                    <td>
                      <a href={`/tickets?status=all&tag=${encodeURIComponent(t.tag)}`}>{t.tag}</a>
                    </td>
                    <td>{t.created}</td>
                    <td>{t.solved}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p class="muted">No tagged tickets in this period.</p>
          )}
          <h3>By channel</h3>
          {r.byChannel.length ? (
            <ul class="plain">
              {r.byChannel.map((c) => (
                <li>
                  {c.channel}: <strong>{c.n}</strong>
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted small">No tickets in this period.</p>
          )}
        </section>
      </div>
      <section class="card">
        <h2>Recent CSAT comments</h2>
        {r.csatComments.length ? (
          <ul class="plain">
            {r.csatComments.map((c) => (
              <li>
                <span class={`badge csat-${c.rating}`}>{c.rating === 'good' ? '👍' : '👎'}</span> <a href={`/tickets/${c.number}`}>#{c.number}</a> “{c.comment}”
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">No comments yet. Surveys are sent when tickets are solved (Settings → General).</p>
        )}
      </section>
    </Layout>
  );
}

reports.get('/reports', async (c) => {
  // Business-hours time zone if set, so the grid matches the team's day.
  const tz = parseSchedule(c.get('auth').workspace.business_hours)?.tz ?? 'UTC';
  const groups = await listGroups(c.get('ws'));
  const group = groups.some((g) => g.id === c.req.query('group')) ? c.req.query('group')! : '';
  const days = periodOf(c.req.query('days'));
  const at = Date.now();
  const [r, prev] = await Promise.all([buildReport(c.get('ws'), days, at, tz, group), previousPeriod(c.get('ws'), days, at, group)]);
  return c.html(<ReportsPage auth={c.get('auth')} csrf={c.get('csrf')} r={r} prev={prev} groups={groups} group={group} />);
});

reports.get('/reports/tickets.csv', async (c) => {
  const days = periodOf(c.req.query('days'));
  const groups = await listGroups(c.get('ws'));
  const group = groups.some((g) => g.id === c.req.query('group')) ? c.req.query('group')! : '';
  const csv = await ticketsCsv(c.get('ws'), days, Date.now(), group);
  return c.body(csv, 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="tickets-last-${days}-days.csv"`,
    'Cache-Control': 'private, no-store',
  });
});
