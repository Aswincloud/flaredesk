import { raw } from 'hono/html';
import type { AuthInfo, Member } from '../lib/context';
import { filterQuery, type ListRow, type QueueCounts, type TicketFilter } from '../lib/search';
import { PRIORITIES, slaState, STATUSES, type ContactRow, type MessageRow, type TicketRow } from '../lib/tickets';
import { Avatar, Csrf, Layout, Time, relTime, type TicketNav } from './layout';
import { Icon, type IconName } from './icons';
import type { SavedView } from '../lib/views';
import type { LinkView } from '../lib/relations';
import type { GroupRow } from '../lib/groups';
import type { FieldRow } from '../lib/fields';
import { PREVIEWABLE } from '../lib/http';
import { FieldInputs } from './settings';
import { SNOOZE_PRESETS } from '../lib/snooze';
import type { ScheduledRow } from '../lib/scheduled';
import { fmtMinutes, type TimeEntry } from '../lib/timetrack';
import { assignable, isAdmin, isCollaborator } from '../lib/context';
import { mentionHandle } from '../lib/notify';
import { splitQuoted } from '../lib/quotes';
import { textToHtml } from '../lib/text';

export const STATUS_LABEL: Record<string, string> = {
  new: 'New',
  open: 'Open',
  pending: 'Pending',
  on_hold: 'On hold',
  solved: 'Solved',
  closed: 'Closed',
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return <span class={`badge s-${status}`}>{label ?? STATUS_LABEL[status] ?? status}</span>;
}

export function PriorityBadge({ priority }: { priority: string }) {
  return <span class={`badge p-${priority}`}>{priority}</span>;
}

export function SlaBadge({ t, at }: { t: TicketRow; at?: number }) {
  const s = slaState(t, at);
  if (s.kind === 'none') {
    return t.sla_paused_at && t.resolution_due_at && (t.status === 'pending' || t.status === 'on_hold') ? (
      <span class="badge sla-paused" title="The resolution clock is stopped while waiting">
        SLA paused
      </span>
    ) : null;
  }
  const label = s.kind === 'overdue' ? `${s.which} overdue ${relTime(s.at, at)}` : `${s.which} due ${relTime(s.at, at)}`;
  return (
    <span class={`badge sla-${s.kind}`} title={new Date(s.at).toISOString()}>
      {s.kind === 'overdue' ? 'Overdue' : 'Due'} · {relTime(s.at, at)}
      <span class="sr-only"> ({label})</span>
    </span>
  );
}

type Filter = Required<TicketFilter>;

function qs(f: Filter, over: Partial<Filter> = {}): string {
  const s = filterQuery(f, over);
  return s ? `?${s}` : '';
}

export function TicketTable({ rows, f, hasMore }: { rows: ListRow[]; f: Filter; hasMore: boolean }) {
  const at = Date.now();
  // aria-sort belongs on the header cell; screen readers ignore it on the link.
  const sortTh = (key: string, label: unknown, cls?: string) => {
    const active = f.sort === key;
    const dir = active && f.dir === 'desc' ? 'asc' : 'desc';
    return (
      <th class={cls} aria-sort={active ? (f.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
        <a href={`/tickets${qs(f, { sort: key, dir, page: 1 })}`} class={active ? 'sorted' : ''}>
          {label}
          {active ? <Icon name={f.dir === 'asc' ? 'arrow-up' : 'arrow-down'} size={12} /> : null}
        </a>
      </th>
    );
  };
  return (
    <div id="ticket-list" hx-get={`/tickets${qs(f)}`} hx-trigger="live from:body" hx-swap="outerHTML" hx-target="this">
      {rows.length === 0 ? (
        <div class="empty">
          <span class="empty-icon">
            <Icon name="inbox" size={22} />
          </span>
          <p>
            <strong>No tickets match.</strong>
          </p>
          <p class="muted">Try another filter, or <a href="/tickets/new">create a ticket</a>.</p>
        </div>
      ) : (
        <table class="tickets">
          <thead>
            <tr>
              <th class="sel">
                <input type="checkbox" id="select-all" aria-label="Select all tickets on this page" />
              </th>
              {sortTh(
                'number',
                <>
                  <span class="sr-only">Number</span>
                  <span aria-hidden="true">#</span>
                </>,
                'hide-sm',
              )}
              <th>Subject</th>
              <th class="hide-sm">Requester</th>
              <th class="col-status hide-sm">Status</th>
              {sortTh('priority', 'Priority', 'hide-sm')}
              <th class="hide-sm">Assignee</th>
              {sortTh('due', 'SLA', 'col-sla hide-sm')}
              {sortTh('updated', 'Updated', 'hide-sm')}
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr class={`ticket-row ${t.last_author === 'contact' && t.status !== 'solved' && t.status !== 'closed' ? 'awaiting' : ''}${t.unread ? ' unread' : ''}`} data-href={`/tickets/${t.number}`}>
                <td class="sel">
                  <input type="checkbox" name="n" value={String(t.number)} form="bulk" class="row-check" aria-label={`Select ticket #${t.number}`} />
                </td>
                <td class="num hide-sm">{t.number}</td>
                <td class="subject">
                  <div class="subject-line">
                    {t.last_author === 'contact' && t.status !== 'solved' && t.status !== 'closed' ? (
                      <span class="awaiting-dot" title="The requester wrote last: waiting on us">
                        <span class="sr-only">Waiting on us: </span>
                      </span>
                    ) : null}
                    <a href={`/tickets/${t.number}`}>
                      {t.subject}
                      {t.unread ? <span class="sr-only"> (new activity)</span> : null}
                    </a>
                  </div>
                  {t.last_snippet ? <div class="snippet muted small">{t.last_snippet.replace(/\s+/g, ' ')}</div> : null}
                  {/* Phones: status and SLA live under the subject, so the subject
                      gets the full width instead of 9 characters. */}
                  <div class="show-sm row-meta muted small">
                    <StatusBadge status={t.status} />
                    <SlaBadge t={t} at={at} />
                    {t.priority !== 'normal' ? <PriorityBadge priority={t.priority} /> : null}
                    <span>#{t.number} · {t.contact_name || t.contact_email}</span>
                  </div>
                </td>
                <td class="hide-sm person">
                  {t.contact_name || t.contact_email ? (
                    <span class="who">
                      <Avatar name={t.contact_name || t.contact_email} />
                      <span>{t.contact_name || t.contact_email}</span>
                    </span>
                  ) : (
                    '—'
                  )}
                </td>
                <td class="hide-sm">
                  <StatusBadge status={t.status} />
                  {t.snoozed_until && t.snoozed_until > at ? (
                    <span class="badge snoozed" title={new Date(t.snoozed_until).toISOString()}>
                      <Icon name="moon" size={12} />
                      <span class="sr-only">Snoozed</span>
                    </span>
                  ) : null}
                </td>
                <td class="hide-sm">
                  <PriorityBadge priority={t.priority} />
                </td>
                <td class="hide-sm person">
                  {t.assignee_name ? (
                    <span class="who">
                      <Avatar name={t.assignee_name} />
                      <span>{t.assignee_name}</span>
                    </span>
                  ) : (
                    <span class="muted">Unassigned</span>
                  )}
                </td>
                <td class="hide-sm">
                  <SlaBadge t={t} at={at} />
                </td>
                <td class="hide-sm when">
                  <Time ms={t.updated_at} rel />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <nav class="pager" aria-label="Pagination">
        {f.page > 1 ? <a href={`/tickets${qs(f, { page: f.page - 1 })}`}>← Newer</a> : <span />}
        {f.page > 1 || hasMore ? <span class="muted">Page {f.page}</span> : <span />}
        {hasMore ? <a href={`/tickets${qs(f, { page: f.page + 1 })}`}>Older →</a> : <span />}
      </nav>
    </div>
  );
}

function Count({ n }: { n: number | undefined }) {
  return n === undefined ? null : <span class="count">{n}</span>;
}

export function TicketListPage(props: {
  auth: AuthInfo;
  csrf: string;
  rows: ListRow[];
  f: Filter;
  hasMore: boolean;
  members: Member[];
  tags: string[];
  groups?: GroupRow[];
  views?: SavedView[];
  counts?: QueueCounts;
  notice?: string | undefined;
  error?: string | undefined;
}) {
  const { f } = props;
  const current = filterQuery(f, { page: 1 });
  const views = props.views ?? [];
  const activeView = views.find((v) => v.query === current);
  const builtIn = ['', 'assignee=me', 'assignee=none', 'status=solved', 'status=all'].includes(current);
  const sub: TicketNav = f.q === 'is:overdue' ? 'overdue' : f.assignee === 'me' ? 'mine' : f.assignee === 'none' ? 'unassigned' : 'inbox';
  return (
    <Layout title="Tickets" csrf={props.csrf} auth={props.auth} nav="tickets" sub={sub} live notice={props.notice}>
      {props.error ? (
        <p class="flash error" role="alert">
          {props.error}
        </p>
      ) : null}
      <div class="page-head">
        <h1>Tickets</h1>
        <div class="row-tight">
          <a class="button secondary" href={`/tickets/board?${filterQuery(f, { page: 1, status: 'active' })}`}>
            <Icon name="board" />
            Board view
          </a>
        </div>
      </div>
      <nav class="quick" aria-label="Views">
        <a href="/tickets" class={f.assignee === '' && f.status === 'active' && !f.q ? 'active' : ''}>
          All active <Count n={props.counts?.active} />
        </a>
        <a href="/tickets?assignee=me" class={f.assignee === 'me' ? 'active' : ''}>
          Mine <Count n={props.counts?.mine} />
        </a>
        <a href="/tickets?assignee=none" class={f.assignee === 'none' ? 'active' : ''}>
          Unassigned <Count n={props.counts?.unassigned} />
        </a>
        {props.counts?.overdue ? (
          <a href="/tickets?q=is%3Aoverdue&sort=due&dir=asc" class={`overdue-view ${f.q === 'is:overdue' ? 'active' : ''}`}>
            Overdue <Count n={props.counts.overdue} />
          </a>
        ) : null}
        <a href="/tickets?status=solved" class={f.status === 'solved' ? 'active' : ''}>
          Solved
        </a>
        <a href="/tickets?status=all" class={f.status === 'all' ? 'active' : ''}>
          All
        </a>
        {views.map((v) => (
          <a href={`/tickets${v.query ? '?' + v.query : ''}`} class={`saved ${activeView?.id === v.id ? 'active' : ''}`} title={v.shared ? 'Shared view' : 'Your view'}>
            <Icon name={v.shared ? 'bookmark' : 'star'} size={13} />
            {v.name}
          </a>
        ))}
      </nav>
      <form class="filters" method="get" action="/tickets" hx-get="/tickets" hx-target="#ticket-list" hx-swap="outerHTML" hx-push-url="true" hx-trigger="change, submit, keyup changed delay:400ms from:#q">
        <label class="grow">
          <span class="sr-only">Search</span>
          <input id="q" type="search" name="q" value={f.q} placeholder="Search… e.g. refund status:open tag:billing from:acme.com is:unassigned" />
        </label>
        <label>
          <span class="sr-only">Status</span>
          <select name="status">
            <option value="active" selected={f.status === 'active'}>
              Active
            </option>
            {STATUSES.map((s) => (
              <option value={s} selected={f.status === s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
            <option value="all" selected={f.status === 'all'}>
              Any status
            </option>
          </select>
        </label>
        <label>
          <span class="sr-only">Assignee</span>
          <select name="assignee">
            <option value="">Anyone</option>
            <option value="me" selected={f.assignee === 'me'}>
              Me
            </option>
            <option value="none" selected={f.assignee === 'none'}>
              Unassigned
            </option>
            {props.members.map((m) => (
              <option value={m.id} selected={f.assignee === m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        {props.groups && props.groups.length ? (
          <label>
            <span class="sr-only">Group</span>
            <select name="group">
              <option value="">Any group</option>
              {props.groups.map((g) => (
                <option value={g.id} selected={f.group === g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          <span class="sr-only">Priority</span>
          <select name="priority">
            <option value="">Any priority</option>
            {PRIORITIES.map((p) => (
              <option value={p} selected={f.priority === p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span class="sr-only">Tag</span>
          <select name="tag">
            <option value="">Any tag</option>
            {props.tags.map((t) => (
              <option value={t} selected={f.tag === t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <input type="hidden" name="sort" value={f.sort} />
        <input type="hidden" name="dir" value={f.dir} />
        <noscript>
          <button type="submit">Filter</button>
        </noscript>
      </form>
      <div class="list-tools">
        {!builtIn && !activeView ? (
          <details class="save-view">
            <summary>Save this view</summary>
            <form method="post" action="/tickets/views" class="row">
              <Csrf token={props.csrf} />
              <input type="hidden" name="query" value={current} />
              <label>
                <span class="sr-only">View name</span>
                <input name="name" required maxlength={60} placeholder="View name, e.g. Urgent billing" />
              </label>
              {isAdmin(props.auth.role) ? (
                <label class="check">
                  <input type="checkbox" name="shared" value="1" /> Share with the team
                </label>
              ) : null}
              <button type="submit" class="secondary">
                Save view
              </button>
            </form>
          </details>
        ) : null}
        {activeView && (activeView.user_id === props.auth.user.id || isAdmin(props.auth.role)) ? (
          <form method="post" action={`/tickets/views/${activeView.id}/delete`} class="inline" data-confirm={`Delete the view "${activeView.name}"?`}>
            <Csrf token={props.csrf} />
            <button type="submit" class="link small">
              Delete view “{activeView.name}”
            </button>
          </form>
        ) : null}
      </div>
      {isCollaborator(props.auth.role) ? null : (
      <form id="bulk" method="post" action="/tickets/bulk" class="bulk-bar" hidden>
        <Csrf token={props.csrf} />
        <input type="hidden" name="back" value={current} />
        <strong>
          <span id="bulk-count">0</span> selected
        </strong>
        <label>
          <span class="sr-only">Set status</span>
          <select name="status">
            <option value="">Status…</option>
            {STATUSES.map((s) => (
              <option value={s}>{STATUS_LABEL[s]}</option>
            ))}
          </select>
        </label>
        <label>
          <span class="sr-only">Set priority</span>
          <select name="priority">
            <option value="">Priority…</option>
            {PRIORITIES.map((p) => (
              <option value={p}>{p}</option>
            ))}
          </select>
        </label>
        <label>
          <span class="sr-only">Assign to</span>
          <select name="assignee">
            <option value="">Assign…</option>
            <option value="me">Me</option>
            <option value="none">Unassigned</option>
            {props.members.map((m) => (
              <option value={m.id}>{m.name}</option>
            ))}
          </select>
        </label>
        <label>
          <span class="sr-only">Add tag</span>
          <input name="add_tag" placeholder="Add tag" maxlength={30} />
        </label>
        <button type="submit">Apply</button>
      </form>
      )}
      <TicketTable rows={props.rows} f={f} hasMore={props.hasMore} />
    </Layout>
  );
}

export interface AttachmentRow {
  id: string;
  message_id: string | null;
  filename: string;
  content_type: string;
  size: number;
}

export interface AuditRow {
  actor_name: string | null;
  actor_type: string;
  action: string;
  detail: string | null;
  created_at: number;
}

export function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function Thread({
  messages,
  attachments,
  attachmentBase,
  ticketNumber,
  csrf,
}: {
  messages: MessageRow[];
  attachments: AttachmentRow[];
  attachmentBase: string;
  ticketNumber?: number;
  /** Agent view only: enables the per-message "Split" action. */
  csrf?: string;
}) {
  const canSplit = !!csrf && !!ticketNumber && messages.filter((m) => m.author_type !== 'system').length > 1;
  return (
    <ol class="thread" id="thread" {...(ticketNumber ? { 'hx-get': `/tickets/${ticketNumber}/thread`, 'hx-trigger': 'live from:body', 'hx-swap': 'outerHTML' } : {})}>
      {messages.map((m) => {
        const files = attachments.filter((a) => a.message_id === m.id);
        const kind = !m.public ? 'note' : m.author_type;
        return (
          <li class={`msg msg-${kind}`} id={`m-${m.id}`}>
            {m.author_type !== 'system' ? <Avatar name={m.author_name || (m.author_type === 'contact' ? 'Requester' : 'Agent')} /> : null}
            <div class="msg-main">
              <div class="msg-head">
                <strong>{m.author_name || (m.author_type === 'contact' ? 'Requester' : m.author_type === 'system' ? 'System' : 'Agent')}</strong>
                {!m.public ? (
                  <span class="badge note-badge">
                    <Icon name="lock" size={11} />
                    Internal note
                  </span>
                ) : null}
                <span class="muted small">
                  <Time ms={m.created_at} />
                </span>
                {canSplit && m.author_type !== 'system' ? (
                  <form method="post" action={`/tickets/${ticketNumber}/split/${m.id}`} class="inline msg-action" data-confirm="Move this message into a new ticket?">
                    <Csrf token={csrf!} />
                    <button type="submit" class="link small" title="Move this message into a new ticket">
                      Split
                    </button>
                  </form>
                ) : null}
              </div>
              <div class="bubble">
                <MessageBody m={m} />
                {files.length ? (
                  <ul class="files">
                    {files.map((a) => (
                      <li>
                        {attachmentBase === '/attachments' && PREVIEWABLE.has(a.content_type.split(';')[0]!.trim().toLowerCase()) ? (
                          <a href={`/attachments/${a.id}/preview`} target="_blank" rel="noopener" class="thumb-link">
                            <img src={`/attachments/${a.id}/preview`} alt={a.filename} loading="lazy" class="thumb" />
                          </a>
                        ) : null}
                        <a href={`${attachmentBase}/${a.id}`} download={a.filename} class="file-chip">
                          <Icon name="paperclip" size={13} />
                          <span class="file-name">{a.filename}</span>
                          <span class="muted">{fmtSize(a.size)}</span>
                        </a>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** Requester emails fold their quoted history; everything else renders as stored. */
function MessageBody({ m }: { m: MessageRow }) {
  if (m.author_type !== 'contact' || !m.body_text) return <div class="msg-body">{raw(m.body_html ?? '')}</div>;
  const { main, quoted } = splitQuoted(m.body_text);
  if (!quoted) return <div class="msg-body">{raw(m.body_html ?? textToHtml(m.body_text))}</div>;
  return (
    <div class="msg-body">
      {raw(textToHtml(main))}
      <details class="quoted">
        <summary class="small muted">Show quoted text</summary>
        <div class="quoted-body">{raw(textToHtml(quoted))}</div>
      </details>
    </div>
  );
}

export interface TicketPageProps {
  auth: AuthInfo;
  csrf: string;
  ticket: TicketRow;
  tags: string[];
  messages: MessageRow[];
  attachments: AttachmentRow[];
  contact: ContactRow | null;
  otherTickets: TicketRow[];
  members: Member[];
  activity: AuditRow[];
  macros?: { id: string; name: string }[];
  links?: LinkView[];
  groups?: GroupRow[];
  fields?: FieldRow[];
  fieldValues?: Record<string, string>;
  ccs?: string[];
  following?: boolean;
  org?: { id: string; name: string; sla_percent?: number | null } | null;
  scheduled?: ScheduledRow[];
  timeEntries?: TimeEntry[];
  /** Workers AI is bound: show "Suggest reply". */
  ai?: boolean;
  /** Published help-center articles that can be linked in a reply. */
  articles?: { title: string; url: string }[];
  csat?: { rating: string | null; comment: string | null } | null;
  error?: string;
  notice?: string;
  /** What the agent typed in a message the server refused, put back in the composer. */
  draft?: { body: string; note: boolean };
}

function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** How long the requester waited: first response and (once solved) resolution. */
function Timings({ t }: { t: TicketRow }) {
  if (!t.first_responded_at && !t.solved_at) return null;
  return (
    <dl class="timings small">
      {t.first_responded_at ? (
        <>
          <dt>First response</dt>
          <dd>{span(t.first_responded_at - t.created_at)}</dd>
        </>
      ) : null}
      {t.solved_at ? (
        <>
          <dt>Resolved in</dt>
          <dd>{span(t.solved_at - t.created_at)}</dd>
        </>
      ) : null}
    </dl>
  );
}

export function TicketSidebar({ ticket, tags, members, csrf, groups = [] }: { ticket: TicketRow; tags: string[]; members: Member[]; csrf: string; groups?: GroupRow[] }) {
  return (
    <form id="ticket-props" class="stack props" method="post" action={`/tickets/${ticket.number}/update`} hx-post={`/tickets/${ticket.number}/update`} hx-trigger="change" hx-target="this" hx-swap="outerHTML">
      <Csrf token={csrf} />
      <label>
        Status
        <select name="status" id="prop-status">
          {STATUSES.map((s) => (
            <option value={s} selected={ticket.status === s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Priority
        <select name="priority" id="prop-priority">
          {PRIORITIES.map((p) => (
            <option value={p} selected={ticket.priority === p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      {groups.length ? (
        <label>
          Group
          <select name="group" id="prop-group">
            <option value="">No group</option>
            {groups.map((g) => (
              <option value={g.id} selected={ticket.group_id === g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label>
        Assignee
        <select name="assignee" id="prop-assignee">
          <option value="">Unassigned</option>
          {members.map((m) => (
            <option value={m.id} selected={ticket.assignee_id === m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Tags <span class="muted small">(comma separated)</span>
        {/* Stable ids let htmx restore focus after the form swaps itself on change. */}
        <input name="tags" id="prop-tags" value={tags.join(', ')} />
      </label>
      <div>
        <SlaBadge t={ticket} />
      </div>
      <Timings t={ticket} />
      <noscript>
        <button type="submit">Save</button>
      </noscript>
    </form>
  );
}

function TimeCard(p: { number: number; entries: TimeEntry[]; csrf: string; me: string; admin: boolean }) {
  const total = p.entries.reduce((a, e) => a + e.minutes, 0);
  return (
    <details class="card time-card" open={p.entries.length > 0}>
      <summary>
        <h2 class="inline-h">Time</h2> <span class="muted">{total ? fmtMinutes(total) : 'none logged'}</span>
      </summary>
      {p.entries.length ? (
        <ul class="plain small">
          {p.entries.map((e) => (
            <li>
              <strong>{fmtMinutes(e.minutes)}</strong> · {e.user_name ?? 'Former agent'}
              {e.note ? <> — {e.note}</> : null} <span class="muted">{new Date(e.created_at).toISOString().slice(0, 10)}</span>
              {p.admin || e.user_id === p.me ? (
                <form method="post" action={`/tickets/${p.number}/time/${e.id}/delete`} class="inline" data-confirm="Delete this time entry?">
                  <Csrf token={p.csrf} />
                  <button type="submit" class="link small" aria-label="Delete time entry" title="Delete">
                    ✕
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <form method="post" action={`/tickets/${p.number}/time`} class="inline-form">
        <Csrf token={p.csrf} />
        <label>
          <span class="sr-only">Time spent</span>
          <input name="duration" placeholder="30m, 1h 15m" required size={8} />
        </label>
        <label>
          <span class="sr-only">What you did (optional)</span>
          <input name="note" placeholder="Note (optional)" maxlength={200} />
        </label>
        <button type="submit" class="secondary">
          Log
        </button>
      </form>
    </details>
  );
}

const CHANNEL_ICON: Record<string, IconName> = { email: 'mail', web: 'globe', api: 'code', chat: 'message', portal: 'globe' };

export function TicketPage(p: TicketPageProps) {
  const t = p.ticket;
  // Collaborators read and add internal notes; the server enforces it, the UI just doesn't offer the rest.
  const collab = isCollaborator(p.auth.role);
  return (
    <Layout title={`#${t.number} ${t.subject}`} csrf={p.csrf} auth={p.auth} nav="tickets" live ticket={t.number} notice={p.notice}>
      <div class={collab ? 'ticket-layout collab-readonly' : 'ticket-layout'}>
        <section class="ticket-main">
          <nav class="crumbs" aria-label="Breadcrumb">
            <a href="/tickets">
              <Icon name="chevron-left" size={14} />
              Tickets
            </a>
            <span aria-hidden="true">/</span>
            <span>#{t.number}</span>
          </nav>
          <div class="page-head">
            <h1>
              <span class="muted">#{t.number}</span> {t.subject}
            </h1>
            <form method="post" action={`/tickets/${t.number}/follow`} class="inline">
              <Csrf token={p.csrf} />
              <input type="hidden" name="follow" value={p.following ? '0' : '1'} />
              <button type="submit" class="secondary small-btn" title={p.following ? 'Stop getting notifications for this ticket' : 'Get in-app notifications for new messages'}>
                {p.following ? '★ Following' : '☆ Follow'}
              </button>
            </form>
          </div>
          <p class="meta">
            <StatusBadge status={t.status} /> <PriorityBadge priority={t.priority} />{' '}
            <span class="muted small">
              <Icon name={CHANNEL_ICON[t.channel] ?? 'message'} size={13} /> via {t.channel}
            </span>
            {t.external_url ? (
              <>
                {' '}
                ·{' '}
                <a href={t.external_url} rel="noopener noreferrer" target="_blank">
                  Open in Chatwoot
                </a>
              </>
            ) : null}
          </p>
          <UnverifiedHint t={t} />
          <DuplicateHint t={t} others={p.otherTickets} links={p.links ?? []} csrf={p.csrf} />
          <div id="presence" class="presence" role="status" aria-live="polite" hidden></div>
          <Thread messages={p.messages} attachments={p.attachments} attachmentBase="/attachments" ticketNumber={t.number} csrf={p.csrf} />
          {p.scheduled && p.scheduled.length ? (
            <ul class="plain scheduled">
              {p.scheduled.map((m) => (
                <li class={`msg ${m.public ? '' : 'msg-note'}`}>
                  <div class="msg-head">
                    <strong>{m.author_name}</strong>
                    <span class="badge">⏱ {m.public ? 'Reply' : 'Note'} scheduled</span>
                    <span class="muted small">
                      <Time ms={m.send_at} />
                    </span>
                  </div>
                  <div class="msg-body small">{m.body.length > 300 ? m.body.slice(0, 300) + '…' : m.body}</div>
                  <div class="row-tight">
                    <form method="post" action={`/tickets/${t.number}/scheduled/${m.id}`} class="inline">
                      <Csrf token={p.csrf} />
                      <input type="hidden" name="action" value="now" />
                      <button type="submit" class="link small">
                        Send now
                      </button>
                    </form>
                    <form method="post" action={`/tickets/${t.number}/scheduled/${m.id}`} class="inline" data-confirm="Cancel this scheduled message?">
                      <Csrf token={p.csrf} />
                      <input type="hidden" name="action" value="cancel" />
                      <button type="submit" class="link small">
                        Cancel
                      </button>
                    </form>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
          <form class="composer stack" method="post" action={`/tickets/${t.number}/messages`} enctype="multipart/form-data" id="composer">
            <Csrf token={p.csrf} />
            {p.error ? <p class="flash error">{p.error}</p> : null}
            {collab ? (
              <p class="help">
                <input type="hidden" name="kind" value="note" />
                Internal note. As a collaborator you can read this ticket and add notes; teammates handle replies to the customer.
              </p>
            ) : null}
            <fieldset class="tabs" hidden={collab}>
              <legend class="sr-only">Message type</legend>
              <label>
                <input type="radio" name="kind" value="reply" checked={!collab && !p.draft?.note} disabled={collab} id="kind-reply" />
                <Icon name="reply" size={15} /> Public reply
              </label>
              <label>
                <input type="radio" name="kind" value="note" checked={collab || !!p.draft?.note} disabled={collab} id="kind-note" />
                <Icon name="lock" size={14} /> Internal note
              </label>
              {p.ai ? (
                <button type="button" class="link small" id="ai-suggest" data-ticket={String(t.number)} title="Draft a reply with AI from the thread and help-center articles">
                  ✨ Suggest reply
                </button>
              ) : null}
              {p.articles && p.articles.length ? (
                <label class="macro-pick">
                  <span class="sr-only">Insert help article link</span>
                  <select id="article-select">
                    <option value="">Insert article…</option>
                    {p.articles.map((a) => (
                      <option value={a.url}>{a.title}</option>
                    ))}
                  </select>
                </label>
              ) : null}
              {p.macros && p.macros.length ? (
                <label class="macro-pick">
                  <span class="sr-only">Insert macro</span>
                  <select id="macro-select" data-ticket={String(t.number)}>
                    <option value="">Insert macro…</option>
                    {p.macros.map((m) => (
                      <option value={m.id}>{m.name}</option>
                    ))}
                  </select>
                </label>
              ) : null}
            </fieldset>
            <label>
              <span class="sr-only">Message</span>
              <textarea
                name="body"
                rows={6}
                required
                placeholder={p.macros && p.macros.length ? 'Write a reply… (r = reply, n = note, / = macro)' : 'Write a reply… (r = reply, n = note)'}
                id="body"
                data-mentions={JSON.stringify(p.members.map((m) => ({ n: m.name, h: mentionHandle(m.name) })))}
              >{p.draft?.body ?? ''}</textarea>
              <ul id="mention-list" class="mention-list" role="listbox" aria-label="Mention a teammate" hidden></ul>
            </label>
            <div class="composer-actions">
              <label class="file">
                <span class="sr-only">Attach files</span>
                <input type="file" name="files" multiple />
              </label>
              <label hidden={collab}>
                <span class="small">Then set status</span>
                <input type="hidden" name="macro_tags" id="composer-macro-tags" value="" />
                <input type="hidden" name="macro_assign" id="composer-macro-assign" value="" />
                <select name="status" id="composer-status" disabled={collab}>
                  <option value="">(unchanged)</option>
                  {STATUSES.map((s) => (
                    <option value={s}>{STATUS_LABEL[s]}</option>
                  ))}
                </select>
              </label>
              <label class="later" hidden={collab}>
                <span class="sr-only">Send later</span>
                <select name="later" id="send-later" title="Send later instead of now" disabled={collab}>
                  <option value="">Send now</option>
                  {Object.entries(SNOOZE_PRESETS).map(([k, label]) => (
                    <option value={k}>Send later: {label.toLowerCase()}</option>
                  ))}
                </select>
              </label>
              <button type="submit" id="send-btn" title="Ctrl/⌘ + Enter">
                {collab ? 'Add note' : 'Send'}
              </button>
              {collab ? null : (
                <button type="submit" name="then" value="solved" class="secondary" id="send-solve" title="Send and mark as solved">
                  Send &amp; solve
                </button>
              )}
            </div>
          </form>
        </section>
        <aside class="ticket-side">
          <div class="card">
            {collab ? (
              <fieldset disabled class="plain-fieldset">
                <TicketSidebar ticket={t} tags={p.tags} members={assignable(p.members)} csrf={p.csrf} groups={p.groups ?? []} />
              </fieldset>
            ) : (
              <TicketSidebar ticket={t} tags={p.tags} members={assignable(p.members)} csrf={p.csrf} groups={p.groups ?? []} />
            )}
          </div>
          {collab ? null : <TimeCard number={t.number} entries={p.timeEntries ?? []} csrf={p.csrf} me={p.auth.user.id} admin={isAdmin(p.auth.role)} />}
          <div class="card">
            <h2>Requester</h2>
            {p.contact ? (
              <>
                <div class="requester">
                  <Avatar name={p.contact.name ?? p.contact.email ?? '?'} />
                  <div class="requester-text">
                    <strong>
                      <a href={`/contacts/${p.contact.id}`}>{p.contact.name ?? p.contact.email ?? '—'}</a>
                    </strong>
                    {p.contact.email ? (
                      <a class="small" href={`mailto:${p.contact.email}`}>
                        {p.contact.email}
                      </a>
                    ) : null}
                    {p.contact.phone ? <span class="small muted">{p.contact.phone}</span> : null}
                  </div>
                </div>
                {p.org ? (
                  <p>
                    <a class="badge" href={`/contacts/orgs/${p.org.id}`}>
                      {p.org.name}
                    </a>
                    {p.org.sla_percent ? <> </> : null}
                    {p.org.sla_percent ? (
                      <span class="badge" title={`SLA targets are ${p.org.sla_percent}% of the standard for this organization`}>
                        ⚡ {p.org.sla_percent}% SLA
                      </span>
                    ) : null}
                  </p>
                ) : null}
                {p.contact.notes ? <p class="contact-notes small">📝 {p.contact.notes}</p> : null}
                <h3>CC</h3>
                {p.ccs && p.ccs.length ? (
                  <ul class="plain">
                    {p.ccs.map((e) => (
                      <li>
                        {e}{' '}
                        <form method="post" action={`/tickets/${t.number}/ccs`} class="inline">
                          <Csrf token={p.csrf} />
                          <input type="hidden" name="remove" value={e} />
                          <button type="submit" class="link small" aria-label={`Remove ${e} from CC`} title="Remove">
                            ✕
                          </button>
                        </form>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p class="muted small">Nobody is copied. CCs receive public replies.</p>
                )}
                <form method="post" action={`/tickets/${t.number}/ccs`} class="inline-form">
                  <Csrf token={p.csrf} />
                  <label>
                    <span class="sr-only">Add CC email</span>
                    <input name="email" type="email" placeholder="colleague@customer.com" required />
                  </label>
                  <button type="submit" class="secondary">
                    Add
                  </button>
                </form>
                <details class="spam">
                  <summary class="small">Mark as spam…</summary>
                  <form method="post" action={`/tickets/${t.number}/spam`} class="stack" data-confirm={`Delete ticket #${t.number} as spam? This cannot be undone.`}>
                    <Csrf token={p.csrf} />
                    <label>
                      <span class="sr-only">Block</span>
                      <select name="block">
                        <option value="address">Delete and block this address</option>
                        {isAdmin(p.auth.role) ? <option value="domain">Delete and block the whole domain</option> : null}
                        <option value="none">Only delete this ticket</option>
                      </select>
                    </label>
                    <button type="submit" class="danger">
                      Delete as spam
                    </button>
                  </form>
                </details>
                {p.otherTickets.length ? (
                  <>
                    <h3>Other tickets</h3>
                    <ul class="plain">
                      {p.otherTickets.map((o) => (
                        <li>
                          <a href={`/tickets/${o.number}`}>
                            #{o.number} {o.subject}
                          </a>{' '}
                          <StatusBadge status={o.status} />
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p class="muted small">No other tickets.</p>
                )}
              </>
            ) : (
              <p class="muted">Unknown requester</p>
            )}
          </div>
          {p.csat ? (
            <div class="card">
              <h2>Satisfaction</h2>
              {p.csat.rating ? (
                <p>
                  <span class={`badge csat-${p.csat.rating}`}>{p.csat.rating === 'good' ? '👍 Good' : '👎 Bad'}</span>
                  {p.csat.comment ? <span class="csat-comment">“{p.csat.comment}”</span> : null}
                </p>
              ) : (
                <p class="muted small">Survey sent, no rating yet.</p>
              )}
            </div>
          ) : null}
          {p.fields && p.fields.length ? (
            <form method="post" action={`/tickets/${t.number}/fields`} class="card stack props">
              <Csrf token={p.csrf} />
              <h2>Details</h2>
              <FieldInputs fields={p.fields} values={p.fieldValues ?? {}} />
              <button type="submit" class="secondary">
                Save details
              </button>
            </form>
          ) : null}
          <SnoozeCard t={t} csrf={p.csrf} />
          <details class="card side-more">
            <summary>
              <h2>Ask a third party</h2>
            </summary>
            <form method="post" action={`/tickets/${t.number}/side`} class="stack">
              <Csrf token={p.csrf} />
              <p class="help">Email a vendor or another team about this ticket. Their reply comes back here as an internal note; the requester never sees it.</p>
              <label>
                To <input name="to" type="email" required maxlength={254} placeholder="vendor@partner.com" />
              </label>
              <label>
                Message <textarea name="body" rows={4} required maxlength={20000}></textarea>
              </label>
              <button type="submit" class="secondary">
                Send email
              </button>
            </form>
          </details>
          <LinksCard t={t} links={p.links ?? []} csrf={p.csrf} />
          <details class="card side-more">
            <summary>
              <h2>Activity</h2>
            </summary>
            <ul class="activity plain">
              {p.activity.map((a) => (
                <li>
                  <span class="muted small">
                    <Time ms={a.created_at} />
                  </span>
                  <br />
                  {a.actor_name ?? a.actor_type} · {ACTION_LABEL[a.action] ?? a.action}
                  {a.detail ? `: ${a.detail}` : ''}
                </li>
              ))}
            </ul>
          </details>
        </aside>
      </div>
    </Layout>
  );
}

function SnoozeCard({ t, csrf }: { t: TicketRow; csrf: string }) {
  if (t.status === 'solved' || t.status === 'closed') return null;
  const snoozed = !!t.snoozed_until && t.snoozed_until > Date.now();
  return (
    <details class="card side-more" open={snoozed}>
      <summary>
        <h2>Snooze</h2>
      </summary>
      {snoozed ? (
        <form method="post" action={`/tickets/${t.number}/snooze`} class="stack">
          <Csrf token={csrf} />
          <p class="small">
            <span aria-hidden="true">💤</span> Snoozed until <Time ms={t.snoozed_until} />
          </p>
          <input type="hidden" name="action" value="unsnooze" />
          <button type="submit" class="secondary">
            Wake up now
          </button>
        </form>
      ) : (
        <form method="post" action={`/tickets/${t.number}/snooze`} class="inline-form">
          <Csrf token={csrf} />
          <label>
            <span class="sr-only">Snooze for</span>
            <select name="preset">
              {Object.entries(SNOOZE_PRESETS).map(([k, label]) => (
                <option value={k}>{label}</option>
              ))}
            </select>
          </label>
          <button type="submit" class="secondary">
            Snooze
          </button>
        </form>
      )}
    </details>
  );
}

function linkLabel(l: LinkView): string {
  if (l.kind === 'merged_into') return l.direction === 'out' ? 'Merged into' : 'Merged in';
  if (l.kind === 'split_from') return l.direction === 'out' ? 'Split from' : 'Split off';
  return 'Related';
}

/**
 * Same requester, still open, opened within a week of this one and not yet
 * linked: probably the same issue written twice. Offer a one-click merge.
 */
function DuplicateHint({ t, others, links, csrf }: { t: TicketRow; others: TicketRow[]; links: LinkView[]; csrf: string }) {
  if (t.status === 'closed' || t.status === 'solved') return null;
  const linked = new Set(links.map((l) => l.number));
  const WEEK = 7 * 86400_000;
  const dupes = others.filter(
    (o) => !linked.has(o.number) && o.status !== 'closed' && o.status !== 'solved' && Math.abs(o.created_at - t.created_at) < WEEK,
  );
  if (!dupes.length) return null;
  return (
    <div class="dup-hint" role="note">
      {dupes.slice(0, 2).map((o) => (
        <form method="post" action={`/tickets/${t.number}/merge`} class="row-tight" data-confirm={`Merge #${t.number} into #${o.number}? Its messages move there and #${t.number} is closed.`}>
          <Csrf token={csrf} />
          <input type="hidden" name="into" value={String(o.number)} />
          <span>
            Possible duplicate: <a href={`/tickets/${o.number}`}>#{o.number} {o.subject}</a> <span class="muted small">(same requester, also open)</span>
          </span>
          <button type="submit" class="secondary small-btn">
            Merge into #{o.number}
          </button>
        </form>
      ))}
    </div>
  );
}

function LinksCard({ t, links, csrf }: { t: TicketRow; links: LinkView[]; csrf: string }) {
  return (
    <details class="card side-more" open={links.length > 0}>
      <summary>
        <h2>Linked tickets{links.length ? ` (${links.length})` : ''}</h2>
      </summary>
      {links.length ? (
        <ul class="plain links">
          {links.map((l) => (
            <li>
              <span class="muted small">{linkLabel(l)}</span>{' '}
              <a href={`/tickets/${l.number}`}>
                #{l.number} {l.subject}
              </a>{' '}
              <StatusBadge status={l.status} />
              {l.kind === 'related' ? (
                <form method="post" action={`/tickets/${t.number}/unlink/${l.id}`} class="inline">
                  <Csrf token={csrf} />
                  <button type="submit" class="link small" aria-label={`Unlink #${l.number}`} title="Unlink">
                    ✕
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p class="muted small">No linked tickets.</p>
      )}
      <form method="post" action={`/tickets/${t.number}/link`} class="inline-form">
        <Csrf token={csrf} />
        <label>
          <span class="sr-only">Related ticket number</span>
          <input name="other" inputmode="numeric" placeholder="#123" required pattern="#?\s*[0-9]{1,9}" />
        </label>
        <button type="submit" class="secondary">
          Link
        </button>
      </form>
      {t.status !== 'closed' ? (
        <details class="merge">
          <summary class="small">Merge into another ticket…</summary>
          <form method="post" action={`/tickets/${t.number}/merge`} class="inline-form" data-confirm={`Merge #${t.number} into the other ticket? Its messages move there and #${t.number} is closed. This cannot be undone.`}>
            <Csrf token={csrf} />
            <label>
              <span class="sr-only">Merge into ticket number</span>
              <input name="into" inputmode="numeric" placeholder="#123" required pattern="#?\s*[0-9]{1,9}" />
            </label>
            <button type="submit" class="danger">
              Merge
            </button>
          </form>
        </details>
      ) : null}
    </details>
  );
}

const ACTION_LABEL: Record<string, string> = {
  'ticket.created': 'created the ticket',
  'message.public': 'replied',
  'message.note': 'added a note',
  status: 'status',
  priority: 'priority',
  assignee: 'assignee',
  group: 'group',
  tags: 'tags',
  subject: 'subject',
  'sla.breached': 'SLA breached',
  'ai.triage': 'AI triage',
  'auto.closed': 'closed automatically',
  merge: 'merge',
  'rule.reply': 'sent an automatic reply',
  'rule.reply_skipped': 'automatic reply not sent',
  split: 'split',
  link: 'linked',
  unlink: 'removed a link',
  csat: 'rated',
  snooze: 'snoozed until',
  unsnooze: 'woke the ticket',
  fields: 'details',
  scheduled: 'scheduled a message for',
  unscheduled: 'cancelled a scheduled message',
  cc: 'CC',
};

export function NewTicketPage({
  auth,
  csrf,
  error,
  values,
  members,
  groups = [],
  fields = [],
  fieldValues = {},
}: {
  auth: AuthInfo;
  csrf: string;
  error?: string;
  values?: Record<string, string>;
  members: Member[];
  groups?: GroupRow[];
  fields?: FieldRow[];
  fieldValues?: Record<string, string>;
}) {
  const v = values ?? {};
  return (
    <Layout title="New ticket" csrf={csrf} auth={auth} nav="tickets">
      <section class="card narrow">
        <h1>New ticket</h1>
        {error ? <p class="flash error">{error}</p> : null}
        <form method="post" action="/tickets/new" class="stack">
          <Csrf token={csrf} />
          <label>
            Requester email <input name="email" type="email" required value={v['email'] ?? ''} />
          </label>
          <label>
            Requester name <input name="name" value={v['name'] ?? ''} />
          </label>
          <label>
            Subject <input name="subject" required maxlength={250} value={v['subject'] ?? ''} />
          </label>
          <label>
            Description <textarea name="body" rows={6} required>{v['body'] ?? ''}</textarea>
          </label>
          <div class="row">
            <label>
              Priority
              <select name="priority">
                {PRIORITIES.map((p) => (
                  <option value={p} selected={(v['priority'] ?? 'normal') === p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Assignee
              <select name="assignee">
                <option value="">Unassigned</option>
                {members.map((m) => (
                  <option value={m.id} selected={v['assignee'] === m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {groups.length ? (
            <label>
              Group
              <select name="group">
                <option value="" selected={v['group'] === ''}>
                  No group
                </option>
                {groups.map((g) => (
                  <option value={g.id} selected={(v['group'] ?? auth.workspace.default_group_id) === g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
              <span class="help">Leave the assignee empty to let a round-robin group pick one.</span>
            </label>
          ) : null}
          <label>
            Tags <input name="tags" value={v['tags'] ?? ''} placeholder="billing, bug" />
          </label>
          <FieldInputs fields={fields} values={fieldValues} />
          <button type="submit">Create ticket</button>
        </form>
      </section>
    </Layout>
  );
}

/**
 * The web form takes any email address and shows a portal link on screen, so
 * whoever submitted it may not own that mailbox. Until the requester writes
 * from their mailbox, remind agents not to disclose account details.
 */
export function UnverifiedHint({ t }: { t: TicketRow }) {
  // Only authenticated mail counts: a forged From: with [#n] must not clear it.
  if (t.channel !== 'web' || t.requester_verified) return null;
  return (
    <div class="dup-hint" role="note">
      <strong>Unverified sender.</strong> This came from the web form, where anyone can type any email address. Don't share account
      details until the requester replies from their mailbox.
    </div>
  );
}
