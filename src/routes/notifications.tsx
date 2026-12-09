import { Hono } from 'hono';
import type { HonoEnv } from '../lib/context';
import { now } from '../lib/db';
import { listNotifications } from '../lib/notify';
import { requireAgent } from '../lib/session';
import { Csrf, Layout, Time } from '../views/layout';

export const notifications = new Hono<HonoEnv>();
notifications.use('/notifications', requireAgent);
notifications.use('/notifications/*', requireAgent);

const ICON: Record<string, string> = { assigned: '👤', reply: '💬', mention: '@', sla: '⏰', csat: '👎' };

notifications.get('/notifications', async (c) => {
  const auth = c.get('auth');
  const rows = await listNotifications(c.get('ws'), auth.user.id, 100);
  return c.html(
    <Layout title="Notifications" csrf={c.get('csrf')} auth={auth} nav="notifications">
      <div class="page-head">
        <h1>Notifications</h1>
        {auth.unread ? (
          <form method="post" action="/notifications/read-all" class="inline">
            <Csrf token={c.get('csrf')} />
            <button type="submit" class="secondary">
              Mark all as read
            </button>
          </form>
        ) : null}
      </div>
      {rows.length ? (
        <ul class="plain notif-list">
          {rows.map((n) => (
            <li class={n.read_at ? '' : 'unread'}>
              <span class="notif-icon" aria-hidden="true">
                {ICON[n.kind] ?? '•'}
              </span>
              <div>
                {n.ticket_number ? <a href={`/notifications/${n.id}`}>{n.text}</a> : <span>{n.text}</span>}
                <div class="muted small">
                  <Time ms={n.created_at} />
                  {n.read_at ? null : <span class="sr-only"> (unread)</span>}
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div class="empty">
          <p>
            <strong>You're all caught up.</strong>
          </p>
          <p class="muted">Assignments, requester replies on your tickets, @mentions in notes and SLA breaches show up here.</p>
        </div>
      )}
    </Layout>,
  );
});

notifications.post('/notifications/read-all', async (c) => {
  await c.get('ws').run('UPDATE notifications SET read_at = ?2 WHERE workspace_id = ?1 AND user_id = ?3 AND read_at IS NULL', now(), c.get('auth').user.id);
  return c.redirect('/notifications', 303);
});

// Opening a notification marks it read and jumps to its ticket.
notifications.get('/notifications/:id', async (c) => {
  const ws = c.get('ws');
  const n = await ws.first<{ id: string; number: number | null }>(
    `SELECT n.id, t.number FROM notifications n LEFT JOIN tickets t ON t.workspace_id = n.workspace_id AND t.id = n.ticket_id
     WHERE n.workspace_id = ?1 AND n.id = ?2 AND n.user_id = ?3`,
    c.req.param('id'),
    c.get('auth').user.id,
  );
  if (!n) return c.notFound();
  await ws.run('UPDATE notifications SET read_at = COALESCE(read_at, ?2) WHERE workspace_id = ?1 AND id = ?3', now(), n.id);
  return c.redirect(n.number ? `/tickets/${n.number}` : '/notifications', 303);
});
