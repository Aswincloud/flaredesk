import type { AuthInfo, Member } from '../lib/context';
import { filterQuery, type ListRow, type TicketFilter } from '../lib/search';
import { slaState, STATUSES } from '../lib/tickets';

type TicketStatus = (typeof STATUSES)[number];
import type { GroupRow } from '../lib/groups';
import { Avatar, Csrf, Layout, relTime } from './layout';
import { Icon } from './icons';

export const BOARD_COLUMNS: [TicketStatus, string][] = [
  ['new', 'New'],
  ['open', 'Open'],
  ['pending', 'Pending'],
  ['on_hold', 'On hold'],
  ['solved', 'Solved (7 days)'],
];

export interface BoardColumn {
  status: TicketStatus;
  label: string;
  rows: ListRow[];
  more: boolean;
}

/**
 * Kanban view of the queue. Cards are dragged between columns (app.js posts
 * the status change); every card also has a "Move to" menu so it works by
 * keyboard and without JavaScript.
 */
export function BoardPage(p: { auth: AuthInfo; csrf: string; columns: BoardColumn[]; f: Required<TicketFilter>; members: Member[]; groups: GroupRow[] }) {
  const listLink = `/tickets?${filterQuery(p.f, { page: 1, status: 'active' })}`;
  return (
    <Layout title="Board" csrf={p.csrf} auth={p.auth} nav="tickets" sub="board">
      <div class="page-head">
        <h1>Board</h1>
        <div class="row-tight">
          <a class="button secondary" href={listLink}>
            <Icon name="list" />
            List view
          </a>
        </div>
      </div>
      <form method="get" action="/tickets/board" class="filters row-tight">
        <label>
          <span class="sr-only">Assignee</span>
          <select name="assignee" data-autosubmit="1">
            <option value="">Anyone</option>
            <option value="me" selected={p.f.assignee === 'me'}>
              Me
            </option>
            <option value="none" selected={p.f.assignee === 'none'}>
              Unassigned
            </option>
            {p.members.map((m) => (
              <option value={m.id} selected={p.f.assignee === m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        {p.groups.length ? (
          <label>
            <span class="sr-only">Group</span>
            <select name="group" data-autosubmit="1">
              <option value="">All groups</option>
              {p.groups.map((g) => (
                <option value={g.id} selected={p.f.group === g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          <span class="sr-only">Search</span>
          <input type="search" name="q" value={p.f.q} placeholder="Search…" />
        </label>
        <button type="submit" class="secondary">
          Filter
        </button>
      </form>
      <div class="board" data-board>
        {p.columns.map((col) => (
          <section class="board-col" data-status={col.status} aria-label={col.label}>
            <h2>
              {col.label} <span class="count">{col.rows.length}{col.more ? '+' : ''}</span>
            </h2>
            <ul class="board-cards">
              {col.rows.map((t) => {
                const sla = slaState(t);
                return (
                  <li class={`board-card prio-${t.priority}`} draggable="true" data-number={t.number}>
                    <a href={`/tickets/${t.number}`} class="board-title">
                      <span class="muted">#{t.number}</span> {t.subject}
                    </a>
                    <div class="small muted">
                      {t.contact_name ?? t.contact_email ?? '—'} · {relTime(t.updated_at)}
                    </div>
                    <div class="board-meta small">
                      {t.priority === 'urgent' || t.priority === 'high' ? <span class={`badge prio-${t.priority}`}>{t.priority}</span> : null}
                      {sla.kind === 'overdue' ? <span class="badge danger">overdue</span> : null}
                      {t.last_author === 'contact' && t.status !== 'solved' ? <span class="badge">waiting on us</span> : null}
                      <span class="assignee">
                        {t.assignee_name ? <Avatar name={t.assignee_name} /> : null}
                        {t.assignee_name ?? 'Unassigned'}
                      </span>
                    </div>
                    <form method="post" action={`/tickets/${t.number}/update`} class="board-move">
                      <Csrf token={p.csrf} />
                      <input type="hidden" name="back" value="board" />
                      <label>
                        <span class="sr-only">Move #{t.number} to</span>
                        <select name="status" data-autosubmit="1">
                          {BOARD_COLUMNS.map(([s, label]) => (
                            <option value={s} selected={s === t.status}>
                              {label.replace(' (7 days)', '')}
                            </option>
                          ))}
                        </select>
                      </label>
                    </form>
                  </li>
                );
              })}
              {col.rows.length === 0 ? <li class="board-empty muted small">Nothing here</li> : null}
            </ul>
          </section>
        ))}
      </div>
    </Layout>
  );
}
