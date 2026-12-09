import { Hono } from 'hono';
import type { HonoEnv } from '../lib/context';
import { csatSummary } from '../lib/csat';
import { listNotifications } from '../lib/notify';
import { queueCounts, type ListRow } from '../lib/search';
import { requireAgent } from '../lib/session';
import { Avatar, Layout, Time } from '../views/layout';
import { SlaBadge, StatusBadge } from '../views/tickets';

// Overview: what needs me now, at a glance. Every block links into the list.

export const home = new Hono<HonoEnv>();
home.use('/overview', requireAgent);

const DAY = 86400_000;

home.get('/overview', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const at = Date.now();
  const startOfDay = at - (at % DAY);
  const due = `COALESCE(CASE WHEN t.first_responded_at IS NULL THEN t.first_response_due_at END, t.resolution_due_at, 9e15)`;
  const [counts, mine, following, notes, today, csat, team] = await Promise.all([
    queueCounts(ws, auth.user.id, at),
    ws.all<ListRow>(
      `SELECT t.*, c.email AS contact_email, c.name AS contact_name, NULL AS assignee_name, NULL AS last_author, NULL AS last_snippet
       FROM tickets t LEFT JOIN contacts c ON c.workspace_id = t.workspace_id AND c.id = t.contact_id
       WHERE t.workspace_id = ?1 AND t.assignee_id = ?2 AND t.status IN ('new','open','pending','on_hold')
       ORDER BY ${due}, t.updated_at DESC LIMIT 8`,
      auth.user.id,
    ),
    ws.all<{ number: number; subject: string; status: string; updated_at: number }>(
      `SELECT t.number, t.subject, t.status, t.updated_at FROM ticket_followers f
       JOIN tickets t ON t.workspace_id = f.workspace_id AND t.id = f.ticket_id
       WHERE f.workspace_id = ?1 AND f.user_id = ?2 AND t.status != 'closed' ORDER BY t.updated_at DESC LIMIT 6`,
      auth.user.id,
    ),
    listNotifications(ws, auth.user.id, 6),
    ws.first<{ created: number; solved: number }>(
      'SELECT SUM(created_at >= ?2) AS created, SUM(solved_at >= ?2) AS solved FROM tickets WHERE workspace_id = ?1 AND (created_at >= ?2 OR solved_at >= ?2)',
      startOfDay,
    ),
    csatSummary(ws, at - 7 * DAY),
    // Team workload: who holds how much, so work can be rebalanced.
    ws.all<{ id: string; name: string; away: number | null; open: number; overdue: number }>(
      `SELECT u.id, u.name, u.away,
         COUNT(t.id) AS open,
         COALESCE(SUM((t.first_responded_at IS NULL AND t.first_response_due_at < ?2) OR (t.resolution_due_at < ?2 AND t.sla_paused_at IS NULL)), 0) AS overdue
       FROM memberships m
       JOIN users u ON u.workspace_id = m.workspace_id AND u.id = m.user_id
       LEFT JOIN tickets t ON t.workspace_id = m.workspace_id AND t.assignee_id = m.user_id AND t.status IN ('new','open','pending','on_hold')
       WHERE m.workspace_id = ?1 AND m.role != 'collaborator'
       GROUP BY u.id ORDER BY open DESC, u.name LIMIT 50`,
      at,
    ),
  ]);
  const first = auth.user.name.split(' ')[0] ?? auth.user.name;
  return c.html(
    <Layout title="Overview" csrf={c.get('csrf')} auth={auth} nav="overview">
      <div class="page-head">
        <h1>Hi {first}</h1>
      </div>
      <section class="stats">
        <a class="stat stat-link" href="/tickets?assignee=me">
          <div class="stat-label">My open tickets</div>
          <div class="stat-value">{counts.mine}</div>
        </a>
        <a class="stat stat-link" href="/tickets?assignee=none">
          <div class="stat-label">Unassigned</div>
          <div class="stat-value">{counts.unassigned}</div>
        </a>
        <a class="stat stat-link" href="/tickets?q=is%3Aoverdue&sort=due&dir=asc">
          <div class="stat-label">Overdue</div>
          <div class="stat-value">{counts.overdue}</div>
        </a>
        <div class="stat">
          <div class="stat-label">Today</div>
          <div class="stat-value">{today?.created ?? 0}</div>
          <div class="stat-hint">created · {today?.solved ?? 0} solved</div>
        </div>
        <a class="stat stat-link" href="/reports?days=7">
          <div class="stat-label">CSAT, 7 days</div>
          <div class="stat-value">{csat.score === null ? '—' : `${csat.score}%`}</div>
          <div class="stat-hint">
            {csat.good} good · {csat.bad} bad
          </div>
        </a>
      </section>
      <div class="report-grid">
        <section class="card">
          <h2>My queue</h2>
          {mine.length ? (
            <ul class="plain queue">
              {mine.map((t) => (
                <li>
                  <a href={`/tickets/${t.number}`}>
                    #{t.number} {t.subject}
                  </a>
                  <div class="muted small">
                    <StatusBadge status={t.status} /> <SlaBadge t={t} at={at} /> {t.contact_name || t.contact_email || ''}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted">Nothing assigned to you. 🎉</p>
          )}
          <p class="small">
            <a href="/tickets?assignee=me&sort=due&dir=asc">All my tickets →</a>
          </p>
        </section>
        <section class="card">
          <h2>Notifications</h2>
          {notes.length ? (
            <ul class="plain queue">
              {notes.map((n) => (
                <li class={n.read_at ? 'muted' : ''}>
                  {n.ticket_number ? <a href={`/notifications/${n.id}`}>{n.text}</a> : n.text}{' '}
                  <span class="muted small">
                    <Time ms={n.created_at} rel />
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted">You're all caught up.</p>
          )}
          <h3>Following</h3>
          {following.length ? (
            <ul class="plain">
              {following.map((t) => (
                <li>
                  <a href={`/tickets/${t.number}`}>
                    #{t.number} {t.subject}
                  </a>{' '}
                  <StatusBadge status={t.status} />
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted small">Follow a ticket (☆ on the ticket page) to see it here.</p>
          )}
        </section>
        {team.length > 1 ? (
          <section class="card">
            <h2>Team workload</h2>
            <table class="list">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Open</th>
                  <th>Overdue</th>
                </tr>
              </thead>
              <tbody>
                {team.map((m) => (
                  <tr>
                    <td>
                      <a href={`/tickets?assignee=${m.id}`} class="who">
                        <Avatar name={m.name} />
                        {m.name}
                      </a>
                      {m.away ? <span class="badge">away</span> : null}
                    </td>
                    <td>{m.open}</td>
                    <td>{m.overdue ? <span class="badge danger">{m.overdue}</span> : '0'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p class="small">
              <a href="/tickets?assignee=none">{counts.unassigned} unassigned →</a>
            </p>
          </section>
        ) : null}
      </div>
    </Layout>,
  );
});
