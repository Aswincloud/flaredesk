import { Hono } from 'hono';
import { addTime, listTime, parseDuration } from '../lib/timetrack';
import { BOARD_COLUMNS, BoardPage } from '../views/board';
import { agentActor, assignable, depsFrom, isAdmin, isCollaborator, listMembers, type AppContext, type HonoEnv } from '../lib/context';
import { downloadResponse, filesFrom, PREVIEWABLE, previewResponse, str, tooLarge } from '../lib/http';
import { listTickets, normalizeFilter, queueCounts } from '../lib/search';
import { requireAgent } from '../lib/session';
import { EMAIL_RE, normEmail } from '../lib/text';
import {
  addMessage,
  createTicket,
  deleteTickets,
  getContact,
  getTicket,
  isPriority,
  isStatus,
  MAX_ATTACHMENT_BYTES,
  safeContentType,
  MAX_BODY,
  MAX_SUBJECT,
  normTags,
  ticketTags,
  updateTicket,
  type MessageRow,
  type TicketChanges,
  type TicketRow,
} from '../lib/tickets';
import type { AttachmentRow, AuditRow } from '../views/tickets';
import { NewTicketPage, TicketListPage, TicketPage, TicketSidebar, TicketTable, Thread } from '../views/tickets';
import type { Scoped } from '../lib/db';
import { renderMacro, type MacroRow } from '../lib/macros';
import { groupExists, listGroups } from '../lib/groups';
import { linkRelated, listLinks, mergeTickets, splitMessage, unlink } from '../lib/relations';
import { blockRefusal, blockSender } from '../lib/blocklist';
import { runRules } from '../lib/rules';
import { addCcs, listCcs, MAX_CCS, removeCc } from '../lib/ccs';
import { auditStmt } from '../lib/audit';
import { fieldInputFromForm, fieldValues, listFields, normalizeValue, saveFieldValues } from '../lib/fields';
import { snoozeTicket, snoozeUntil, unsnooze, workspaceTimeZone } from '../lib/snooze';
import { listScheduled, scheduleMessage, sendDue } from '../lib/scheduled';
import { startSideConversation } from '../lib/side';
import { rateLimit } from '../lib/ratelimit';
import { searchArticles } from './kb';
import { canonicalViewQuery, createView, deleteView, listViews } from '../lib/views';

export const tickets = new Hono<HonoEnv>();

tickets.use('/tickets', requireAgent);
tickets.use('/tickets/*', requireAgent);
tickets.use('/attachments/*', requireAgent);
tickets.use('/live', requireAgent);

async function allTags(ws: Scoped): Promise<string[]> {
  const rows = await ws.all<{ name: string }>('SELECT name FROM tags WHERE workspace_id = ?1 ORDER BY name LIMIT 500');
  return rows.map((r) => r.name);
}

tickets.get('/tickets', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const f = normalizeFilter(c.req.query());
  const { rows, hasMore } = await listTickets(ws, f, auth.user.id);
  // htmx swaps only the table for filter changes and live refreshes.
  if (c.req.header('HX-Request') && c.req.header('HX-Target') === 'ticket-list') {
    return c.html(<TicketTable rows={rows} f={f} hasMore={hasMore} />);
  }
  const [members, tags, views, groups, counts] = await Promise.all([listMembers(ws).then(assignable), allTags(ws), listViews(ws, auth.user.id), listGroups(ws), queueCounts(ws, auth.user.id)]);
  const bulk = Number(c.req.query('bulk') ?? '');
  const notice = c.req.query('spam')
    ? 'Deleted as spam.'
    : c.req.query('bulk') !== undefined ? `Updated ${bulk} ${bulk === 1 ? 'ticket' : 'tickets'}.` : c.req.query('view') === 'saved' ? 'View saved.' : c.req.query('view') === 'deleted' ? 'View deleted.' : undefined;
  const error = c.req.query('error') === 'view' ? 'Could not save the view: give it a name (up to 30 views each).' : undefined;
  return c.html(
    <TicketListPage auth={auth} csrf={c.get('csrf')} rows={rows} f={f} hasMore={hasMore} members={members} tags={tags} groups={groups} views={views} counts={counts} notice={notice} error={error} />,
  );
});

// --- Command palette ---------------------------------------------------------

tickets.get('/tickets/quick', async (c) => {
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  if (!q) return c.json({ tickets: [] });
  const f = normalizeFilter({ q, status: 'all', sort: 'updated', dir: 'desc' });
  const { rows } = await listTickets(c.get('ws'), f, c.get('auth').user.id, 8);
  return c.json({ tickets: rows.map((r) => ({ number: r.number, subject: r.subject, status: r.status })) });
});

// Queue sizes for the sidebar. A separate request (not part of every page
// render) so pages that don't otherwise touch tickets stay one query cheaper.
tickets.get('/tickets/counts', async (c) => {
  return c.json(await queueCounts(c.get('ws'), c.get('auth').user.id));
});

// --- Board -------------------------------------------------------------------

const SOLVED_WINDOW = 7 * 86_400_000;
const BOARD_LIMIT = 50;

tickets.get('/tickets/board', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const f = normalizeFilter({ ...c.req.query(), page: '1', sort: 'updated', dir: 'desc' });
  // Columns are the statuses, so a status: operator in the search would put the same tickets in every column.
  f.q = f.q.replace(/(^|\s)status:\S*/gi, ' ').trim();
  const columns = await Promise.all(
    BOARD_COLUMNS.map(async ([status, label]) => {
      const { rows, hasMore } = await listTickets(ws, { ...f, status }, auth.user.id, BOARD_LIMIT);
      // Solved shows only the last week, so the column stays a "recently done" list.
      const keep = status === 'solved' ? rows.filter((r) => (r.solved_at ?? r.updated_at) >= Date.now() - SOLVED_WINDOW) : rows;
      return { status, label, rows: keep, more: status !== 'solved' && hasMore };
    }),
  );
  const [members, groups] = await Promise.all([listMembers(ws).then(assignable), listGroups(ws)]);
  return c.html(<BoardPage auth={auth} csrf={c.get('csrf')} columns={columns} f={f} members={members} groups={groups} />);
});

// --- Saved views -----------------------------------------------------------

tickets.post('/tickets/views', async (c) => {
  const auth = c.get('auth');
  const b = await c.req.parseBody();
  const r = await createView(c.get('ws'), auth.user.id, auth.role, str(b['name']), str(b['query']), str(b['shared']) === '1');
  if (typeof r === 'string') return c.redirect(`/tickets?${canonicalViewQuery(str(b['query']))}&error=view`, 303);
  return c.redirect(`/tickets?${r.query}${r.query ? '&' : ''}view=saved`, 303);
});

tickets.post('/tickets/views/:id/delete', async (c) => {
  const auth = c.get('auth');
  const ok = await deleteView(c.get('ws'), auth.user.id, auth.role, c.req.param('id'));
  if (!ok) return c.notFound();
  return c.redirect('/tickets?view=deleted', 303);
});

// --- Bulk actions ----------------------------------------------------------

// Each ticket update costs several D1 queries; keep a bulk request well inside
// the per-invocation query budget.
export const MAX_BULK = 50;

tickets.post('/tickets/bulk', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const b = await c.req.parseBody({ all: true });
  const raw = b['n'];
  const numbers = [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map((v) => (typeof v === 'string' ? v : '')).filter((v) => /^\d{1,9}$/.test(v)))].slice(0, MAX_BULK);
  const back = canonicalViewQuery(str(b['back']));
  const sep = back ? '&' : '';
  if (!numbers.length) return c.redirect(`/tickets?${back}${sep}bulk=0`, 303);

  const changes: TicketChanges = {};
  const status = str(b['status']);
  const priority = str(b['priority']);
  const assignee = str(b['assignee']);
  const addTag = normTags(str(b['add_tag']))[0];
  if (status && isStatus(status)) changes.status = status;
  if (priority && isPriority(priority)) changes.priority = priority;
  if (assignee) {
    if (assignee === 'none') changes.assigneeId = null;
    else if (assignee === 'me') changes.assigneeId = auth.user.id;
    else if (assignable(await listMembers(ws)).some((m) => m.id === assignee)) changes.assigneeId = assignee;
    else return c.text('Unknown assignee', 400);
  }
  if (!Object.keys(changes).length && !addTag) return c.redirect(`/tickets?${back}${sep}bulk=0`, 303);

  const deps = depsFrom(c);
  const actor = agentActor(auth);
  let updated = 0;
  for (const n of numbers) {
    const t = await getTicket(ws, Number(n));
    if (!t) continue;
    const ch: TicketChanges = { ...changes };
    if (addTag) {
      const current = await ticketTags(ws, t.id);
      if (!current.includes(addTag)) ch.tags = [...current, addTag];
    }
    if (!Object.keys(ch).length) continue;
    await updateTicket(deps, ws, auth.workspace, t, ch, actor);
    updated++;
  }
  return c.redirect(`/tickets?${back}${sep}bulk=${updated}`, 303);
});

tickets.get('/tickets/new', async (c) => {
  const ws = c.get('ws');
  return c.html(<NewTicketPage auth={c.get('auth')} csrf={c.get('csrf')} members={assignable(await listMembers(ws))} groups={await listGroups(ws)} fields={await listFields(ws)} />);
});

tickets.post('/tickets/new', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const values = {
    email: normEmail(str(b['email'])),
    name: str(b['name']),
    subject: str(b['subject']),
    body: str(b['body']),
    priority: str(b['priority']) || 'normal',
    assignee: str(b['assignee']),
    tags: str(b['tags']),
    group: str(b['group']),
  };
  const members = assignable(await listMembers(ws));
  const groups = await listGroups(ws);
  const fields = await listFields(ws);
  const fieldInput = fieldInputFromForm(b, fields);
  let error = '';
  if (!EMAIL_RE.test(values.email)) error = 'Enter a valid requester email.';
  else if (!values.subject) error = 'Subject is required.';
  else if (values.subject.length > MAX_SUBJECT) error = `Subject must be at most ${MAX_SUBJECT} characters.`;
  else if (!values.body) error = 'Description is required.';
  else if (values.body.length > MAX_BODY) error = `Description must be at most ${MAX_BODY.toLocaleString('en')} characters.`;
  else if (values.name.length > 200) error = 'Requester name must be at most 200 characters.';
  else if (!isPriority(values.priority)) error = 'Unknown priority.';
  else if (values.assignee && !members.some((m) => m.id === values.assignee)) error = 'Unknown assignee.';
  else if (values.group && !groups.some((g) => g.id === values.group)) error = 'Unknown group.';
  for (const f of fields) {
    if (error || !(f.id in fieldInput)) continue;
    const r = normalizeValue(f, fieldInput[f.id]);
    if ('error' in r) error = r.error + '.';
  }
  if (error) {
    const fv = Object.fromEntries(Object.entries(fieldInput).map(([k, v]) => [k, String(v ?? '')]));
    return c.html(<NewTicketPage auth={auth} csrf={c.get('csrf')} members={members} groups={groups} fields={fields} fieldValues={fv} error={error} values={values} />, 400);
  }
  const { ticket } = await createTicket(depsFrom(c), ws, auth.workspace, {
    subject: values.subject,
    body: values.body,
    channel: 'web',
    contact: { email: values.email, name: values.name || null },
    priority: values.priority as TicketRow['priority'],
    tags: normTags(values.tags),
    assigneeId: values.assignee || null,
    // The form always sends the field when groups exist; '' means "no group".
    ...('group' in b ? { groupId: values.group || null } : {}),
    actor: agentActor(auth),
    authorType: 'agent',
    acknowledge: false,
    // Not a web-form submission: a teammate entered the address, and no
    // on-screen link exists that a stranger could hold.
    requesterVerified: true,
    fields: { input: fieldInput, defs: fields },
  });
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

async function loadTicket(ws: Scoped, n: string): Promise<TicketRow | null> {
  return /^\d{1,9}$/.test(n) ? getTicket(ws, Number(n)) : null;
}

async function threadData(ws: Scoped, ticketId: string) {
  const [messages, attachments] = await Promise.all([
    ws.all<MessageRow>('SELECT * FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at, rowid', ticketId),
    ws.all<AttachmentRow>(
      'SELECT id, message_id, filename, content_type, size FROM attachments WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at',
      ticketId,
    ),
  ]);
  return { messages, attachments };
}

async function renderTicket(c: AppContext, ticket: TicketRow, extra: { error?: string; notice?: string; status?: number; draft?: { body: string; note: boolean } } = {}) {
  const ws = c.get('ws');
  const [tags, thread, contact, members, activity, otherTickets, macros, links, rating, groups, fields, values, ccs, following, org, scheduled, articles, timeEntries] = await Promise.all([
    ticketTags(ws, ticket.id),
    threadData(ws, ticket.id),
    getContact(ws, ticket.contact_id),
    listMembers(ws),
    ws.all<AuditRow>(
      'SELECT actor_name, actor_type, action, detail, created_at FROM audit_log WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at DESC, rowid DESC LIMIT 50',
      ticket.id,
    ),
    ticket.contact_id
      ? ws.all<TicketRow>(
          'SELECT * FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2 AND id != ?3 ORDER BY created_at DESC LIMIT 10',
          ticket.contact_id,
          ticket.id,
        )
      : Promise.resolve([]),
    ws.all<{ id: string; name: string }>('SELECT id, name FROM macros WHERE workspace_id = ?1 ORDER BY usage_count DESC, name LIMIT 200'),
    listLinks(ws, ticket.id),
    ws.first<{ rating: string | null; comment: string | null }>('SELECT rating, comment FROM csat_ratings WHERE workspace_id = ?1 AND ticket_id = ?2', ticket.id),
    listGroups(ws),
    listFields(ws),
    fieldValues(ws, ticket.id),
    listCcs(ws, ticket.id),
    ws.first('SELECT user_id FROM ticket_followers WHERE workspace_id = ?1 AND ticket_id = ?2 AND user_id = ?3', ticket.id, c.get('auth').user.id),
    ws.first<{ id: string; name: string; sla_percent: number | null }>(
      'SELECT o.id, o.name, o.sla_percent FROM contacts ct JOIN organizations o ON o.workspace_id = ct.workspace_id AND o.id = ct.organization_id WHERE ct.workspace_id = ?1 AND ct.id = ?2',
      ticket.contact_id ?? '',
    ),
    listScheduled(ws, ticket.id),
    ws.all<{ title: string; slug: string }>('SELECT title, slug FROM articles WHERE workspace_id = ?1 AND published = 1 ORDER BY views DESC, title LIMIT 100'),
    listTime(ws, ticket.id),
  ]);
  const origin = new URL(c.req.url).origin;
  const kbLinks = articles.map((a) => ({ title: a.title, url: `${origin}/w/${c.get('auth').workspace.slug}/kb/${a.slug}` }));
  return c.html(
    <TicketPage
      auth={c.get('auth')}
      csrf={c.get('csrf')}
      ticket={ticket}
      tags={tags}
      messages={thread.messages}
      attachments={thread.attachments}
      contact={contact}
      otherTickets={otherTickets}
      members={members}
      activity={activity}
      macros={macros}
      links={links}
      csat={rating}
      groups={groups}
      fields={fields}
      fieldValues={values}
      ccs={ccs}
      following={!!following}
      org={org}
      scheduled={scheduled}
      ai={!!c.env.AI}
      articles={kbLinks}
      timeEntries={timeEntries}
      {...(extra.error ? { error: extra.error } : {})}
      {...(extra.notice ? { notice: extra.notice } : {})}
      {...(extra.draft ? { draft: extra.draft } : {})}
    />,
    (extra.status ?? 200) as 200,
  );
}

tickets.get('/tickets/:n{[0-9]+}', async (c) => {
  const ticket = await loadTicket(c.get('ws'), c.req.param('n'));
  if (!ticket) return c.notFound();
  // Opening the ticket clears its "new activity" marker for this agent.
  await c
    .get('ws')
    .run(
      'INSERT INTO ticket_reads (workspace_id, ticket_id, user_id, seen_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (workspace_id, ticket_id, user_id) DO UPDATE SET seen_at = excluded.seen_at',
      ticket.id,
      c.get('auth').user.id,
      Date.now(),
    );
  const merged = c.req.query('merged');
  const notice = c.req.query('scheduled')
    ? 'Scheduled. It will be sent automatically; you can cancel or send it now below the thread.'
    : c.req.query('fields')
    ? 'Details saved.'
    : c.req.query('snoozed')
    ? 'Snoozed. The ticket comes back on its own, or earlier if the requester replies.'
    : c.req.query('sent')
    ? 'Reply sent.'
    : c.req.query('noted')
      ? 'Note added.'
      : merged && /^\d{1,9}$/.test(merged)
        ? `Ticket #${merged} was merged into this one.`
        : undefined;
  return renderTicket(c, ticket, notice ? { notice } : {});
});

// A macro rendered for this ticket. The composer inserts the text for the
// agent to review; nothing is sent from here.
tickets.get('/tickets/:n{[0-9]+}/macros/:id', async (c) => {
  const ws = c.get('ws');
  const auth = c.get('auth');
  const ticket = await loadTicket(ws, c.req.param('n'));
  const macro = await ws.first<MacroRow>('SELECT id, name, body, set_status, is_note, usage_count, add_tags, assign_self FROM macros WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!ticket || !macro) return c.json({ error: 'not_found' }, 404);
  const contact = await getContact(ws, ticket.contact_id);
  await ws.run('UPDATE macros SET usage_count = usage_count + 1 WHERE workspace_id = ?1 AND id = ?2', macro.id);
  return c.json({
    body: renderMacro(macro.body, { ticket, contact, agent: auth.user, workspace: auth.workspace }),
    status: macro.set_status,
    note: !!macro.is_note,
    tags: normTags(macro.add_tags ?? ''),
    assign: !!macro.assign_self,
  });
});

tickets.get('/tickets/:n{[0-9]+}/thread', async (c) => {
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.body(null, 404);
  const { messages, attachments } = await threadData(ws, ticket.id);
  return c.html(<Thread messages={messages} attachments={attachments} attachmentBase="/attachments" ticketNumber={ticket.number} csrf={c.get('csrf')} />);
});

tickets.post('/tickets/:n{[0-9]+}/messages', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  let ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.text('Ticket not found', 404);
  const b = await c.req.parseBody({ all: true });
  const body = str(b['body']);
  const isNote = str(b['kind']) === 'note';
  // "Send & solve" posts then=solved; otherwise the status picker decides.
  const status = str(b['then']) || str(b['status']);
  const files = await filesFrom(b['files']);
  // Collaborators may only add a plain internal note: no customer reply, status, macro side effects or scheduling.
  if (isCollaborator(auth.role) && (!isNote || status || str(b['later']) || str(b['macro_tags']) || str(b['macro_assign']))) {
    return c.text('Collaborators can add internal notes only.', 403);
  }
  // A refused message comes back in the composer: the browser's saved draft
  // was cleared when the form was submitted, so this is the only copy left.
  const draft = { body, note: isNote };
  if (!body) return renderTicket(c, ticket, { error: 'Write a message first.', status: 400 });
  if (body.length > MAX_BODY) return renderTicket(c, ticket, { error: `Messages are limited to ${MAX_BODY.toLocaleString('en')} characters.`, status: 400, draft });
  if (status && !isStatus(status)) return renderTicket(c, ticket, { error: 'Unknown status.', status: 400, draft });
  if (tooLarge(files)) {
    return renderTicket(c, ticket, { error: `Attachments are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB each. Your message is still below; attach the files again.`, status: 400, draft });
  }
  const deps = depsFrom(c);
  const actor = agentActor(auth);
  let text = body;
  if (!isNote) {
    const me = await ws.first<{ signature: string | null }>('SELECT signature FROM users WHERE workspace_id = ?1 AND id = ?2', auth.user.id);
    // Skip if the agent already pasted it (e.g. from a macro).
    if (me?.signature && !text.includes(me.signature)) text = `${text}\n\n${me.signature}`;
  }
  const later = str(b['later']);
  if (later) {
    const sendAt = snoozeUntil(later, Date.now(), workspaceTimeZone(auth.workspace));
    if (!sendAt) return renderTicket(c, ticket, { error: 'Choose when to send.', status: 400, draft });
    if (files.length) return renderTicket(c, ticket, { error: 'Messages with attachments can only be sent now.', status: 400, draft });
    await scheduleMessage(ws, ticket.id, { id: auth.user.id, name: auth.user.name }, text, !isNote, status && isStatus(status) ? status : null, sendAt);
    await auditStmt(ws, ticket.id, actor, 'scheduled', new Date(sendAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC').run();
    return c.redirect(`/tickets/${ticket.number}?scheduled=1`, 303);
  }
  const r = await addMessage(deps, ws, auth.workspace, ticket, { body: text, public: !isNote, authorType: 'agent', actor, attachments: files });
  ticket = r.ticket;
  // Tags and self-assignment carried over from a macro the agent inserted.
  const after: TicketChanges = status && isStatus(status) ? { status } : {};
  const macroTags = normTags(str(b['macro_tags']));
  if (macroTags.length) {
    const current = await ticketTags(ws, ticket.id);
    const merged = [...new Set([...current, ...macroTags])];
    if (merged.length !== current.length) after.tags = merged;
  }
  if (str(b['macro_assign']) === '1' && ticket.assignee_id !== auth.user.id) after.assigneeId = auth.user.id;
  // Workspace option: whoever answers an unassigned ticket owns it.
  else if (!isNote && !ticket.assignee_id && auth.workspace.assign_on_reply) after.assigneeId = auth.user.id;
  if (Object.keys(after).length) await updateTicket(deps, ws, auth.workspace, ticket, after, actor);
  return c.redirect(`/tickets/${ticket.number}?${isNote ? 'noted' : 'sent'}=1`, 303);
});

tickets.post('/tickets/:n{[0-9]+}/update', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.text('Ticket not found', 404);
  const b = await c.req.parseBody();
  const changes: TicketChanges = {};
  const status = str(b['status']);
  const priority = str(b['priority']);
  if (status) {
    if (!isStatus(status)) return c.text('Unknown status', 400);
    changes.status = status;
  }
  if (priority) {
    if (!isPriority(priority)) return c.text('Unknown priority', 400);
    changes.priority = priority;
  }
  if ('assignee' in b) {
    const a = str(b['assignee']);
    const members = assignable(await listMembers(ws));
    if (a && !members.some((m) => m.id === a)) return c.text('Unknown assignee', 400);
    changes.assigneeId = a || null;
  }
  if ('tags' in b) changes.tags = normTags(str(b['tags']));
  if ('group' in b) {
    const g = str(b['group']);
    if (g && !(await groupExists(ws, g))) return c.text('Unknown group', 400);
    changes.groupId = g || null;
  }
  const next = await updateTicket(depsFrom(c), ws, auth.workspace, ticket, changes, agentActor(auth));
  if (c.req.header('HX-Request')) {
    c.header('HX-Trigger', JSON.stringify({ toast: 'Saved' }));
    return c.html(<TicketSidebar ticket={next} tags={await ticketTags(ws, next.id)} members={assignable(await listMembers(ws))} csrf={c.get('csrf')} groups={await listGroups(ws)} />);
  }
  // The board's no-JS "Move to" menu comes back to the board.
  if (str(b['back']) === 'board') return c.redirect('/tickets/board', 303);
  return c.redirect(`/tickets/${next.number}`, 303);
});

// --- Merge, split, related links ---------------------------------------------

async function otherTicket(ws: Scoped, raw: unknown): Promise<TicketRow | null> {
  const m = /^#?\s*(\d{1,9})$/.exec(str(raw));
  return m ? getTicket(ws, Number(m[1])) : null;
}

tickets.post('/tickets/:n{[0-9]+}/merge', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const target = await otherTicket(ws, (await c.req.parseBody())['into']);
  if (!target) return renderTicket(c, ticket, { error: 'Enter the number of an existing ticket to merge into.', status: 400 });
  const err = await mergeTickets(depsFrom(c), ws, auth.workspace, ticket, target, agentActor(auth));
  if (err) return renderTicket(c, ticket, { error: err, status: 400 });
  return c.redirect(`/tickets/${target.number}?merged=${ticket.number}`, 303);
});

tickets.post('/tickets/:n{[0-9]+}/link', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const other = await otherTicket(ws, (await c.req.parseBody())['other']);
  if (!other) return renderTicket(c, ticket, { error: 'Enter the number of an existing ticket to link.', status: 400 });
  const err = await linkRelated(ws, ticket, other, agentActor(auth));
  if (err) return renderTicket(c, ticket, { error: err, status: 400 });
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

tickets.post('/tickets/:n{[0-9]+}/unlink/:id', async (c) => {
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket || !(await unlink(ws, ticket, c.req.param('id'), agentActor(c.get('auth'))))) return c.notFound();
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

tickets.post('/tickets/:n{[0-9]+}/split/:messageId', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const r = await splitMessage(depsFrom(c), ws, auth.workspace, ticket, c.req.param('messageId'), agentActor(auth));
  if (typeof r === 'string') return renderTicket(c, ticket, { error: r, status: 400 });
  return c.redirect(`/tickets/${r.number}`, 303);
});

// --- AI reply suggestion ---------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/suggest', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.json({ error: 'not_found' }, 404);
  if (!c.env.AI) return c.json({ error: 'AI is not configured on this install.' }, 503);
  if (!(await rateLimit(c.env.DB, auth.workspace.id, `ai-suggest:${auth.user.id}`, 20, 10 * 60 * 1000))) {
    return c.json({ error: 'Too many suggestions; try again in a few minutes.' }, 429);
  }
  const msgs = await ws.all<MessageRow>(
    'SELECT * FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND public = 1 ORDER BY created_at DESC, rowid DESC LIMIT 8',
    ticket.id,
  );
  const articles = await searchArticles(ws, ticket.subject.split(/\s+/).filter((w) => w.length > 3).slice(0, 3).join(' '), 3, true);
  const { suggestReply } = await import('../lib/ai');
  const text = await suggestReply(c.env.AI, {
    subject: ticket.subject,
    thread: msgs.reverse().map((m) => ({ from: m.author_type === 'contact' ? 'Customer' : 'Agent', text: m.body_text })),
    articles: articles.map((a) => ({ title: a.title, body: a.body })),
    workspace: auth.workspace.name,
    locale: auth.workspace.locale,
    agent: auth.user.name.split(' ')[0] ?? auth.user.name,
  }).catch(() => null);
  if (!text) return c.json({ error: 'No suggestion this time.' }, 502);
  return c.json({ body: text });
});

// --- Scheduled messages --------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/scheduled/:id', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const action = str((await c.req.parseBody())['action']);
  const id = c.req.param('id');
  if (action === 'now') {
    // Bring it due; the same code path as the cron sends it.
    const r = await ws.run('UPDATE scheduled_messages SET send_at = 0 WHERE workspace_id = ?1 AND id = ?2 AND ticket_id = ?3', id, ticket.id);
    if (!r.meta.changes) return c.notFound();
    const sent = await sendDue(depsFrom(c), ws, auth.workspace, 1);
    if (!sent) return renderTicket(c, ticket, { error: 'The message could not be sent (the ticket may be closed).', status: 409 });
    return c.redirect(`/tickets/${ticket.number}?sent=1`, 303);
  }
  const r = await ws.run('DELETE FROM scheduled_messages WHERE workspace_id = ?1 AND id = ?2 AND ticket_id = ?3', id, ticket.id);
  if (!r.meta.changes) return c.notFound();
  await auditStmt(ws, ticket.id, agentActor(auth), 'unscheduled').run();
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

// --- Side conversations -------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/side', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const b = await c.req.parseBody();
  const to = normEmail(str(b['to']));
  const text = str(b['body']);
  if (!EMAIL_RE.test(to)) return renderTicket(c, ticket, { error: 'Enter the email of the person to ask.', status: 400 });
  if (!text || text.length > 20_000) return renderTicket(c, ticket, { error: 'Write a message (up to 20,000 characters).', status: 400 });
  if (!(await rateLimit(c.env.DB, auth.workspace.id, `side:${auth.user.id}`, 30, 60 * 60 * 1000))) {
    return renderTicket(c, ticket, { error: 'Too many emails to third parties; try again later.', status: 429 });
  }
  await startSideConversation(depsFrom(c), ws, auth.workspace, ticket, to, text, agentActor(auth));
  return c.redirect(`/tickets/${ticket.number}?noted=1`, 303);
});

// --- Time tracking -----------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/time', async (c) => {
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const b = await c.req.parseBody();
  const minutes = parseDuration(str(b['duration']));
  if (minutes === null) return renderTicket(c, ticket, { error: 'Enter time like 45m, 1h 30m or 1:30 (up to 24h).', status: 400 });
  const note = str(b['note']).slice(0, 200) || null;
  await addTime(ws, ticket.id, c.get('auth').user.id, minutes, note);
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

tickets.post('/tickets/:n{[0-9]+}/time/:id/delete', async (c) => {
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const auth = c.get('auth');
  // Agents remove their own mistakes; admins can tidy anyone's.
  const res = await ws.run(
    'DELETE FROM time_entries WHERE workspace_id = ?1 AND id = ?2 AND ticket_id = ?3 AND (?4 = 1 OR user_id = ?5)',
    c.req.param('id'),
    ticket.id,
    isAdmin(auth.role) ? 1 : 0,
    auth.user.id,
  );
  if (!res.meta.changes) return c.notFound();
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

// --- Follow ------------------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/follow', async (c) => {
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const me = c.get('auth').user.id;
  if (str((await c.req.parseBody())['follow']) === '0') {
    await ws.run('DELETE FROM ticket_followers WHERE workspace_id = ?1 AND ticket_id = ?2 AND user_id = ?3', ticket.id, me);
  } else {
    await ws.run('INSERT OR IGNORE INTO ticket_followers (workspace_id, ticket_id, user_id, created_at) VALUES (?1, ?2, ?3, ?4)', ticket.id, me, Date.now());
  }
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

// --- CCs ---------------------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/ccs', async (c) => {
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const b = await c.req.parseBody();
  const remove = str(b['remove']);
  if (remove) {
    await removeCc(ws, ticket.id, remove);
    await auditStmt(ws, ticket.id, agentActor(c.get('auth')), 'cc', `removed ${remove}`).run();
    return c.redirect(`/tickets/${ticket.number}`, 303);
  }
  const contact = await getContact(ws, ticket.contact_id);
  const added = await addCcs(ws, ticket.id, str(b['email']).split(/[,\s]+/), [contact?.email ?? '']);
  if (!added.length) return renderTicket(c, ticket, { error: `Enter a new, valid email (not the requester or a teammate; up to ${MAX_CCS} CCs).`, status: 400 });
  await auditStmt(ws, ticket.id, agentActor(c.get('auth')), 'cc', `added ${added.join(', ')}`).run();
  return c.redirect(`/tickets/${ticket.number}`, 303);
});

// --- Spam --------------------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/spam', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const contact = await getContact(ws, ticket.contact_id);
  const block = str((await c.req.parseBody())['block']);
  const email = contact?.email ?? '';
  // Blocking a whole domain affects every sender there, so it's an admin decision.
  if (block === 'domain' && !isAdmin(auth.role)) return renderTicket(c, ticket, { error: 'Only admins can block a whole domain.', status: 403 });
  // Spam deletion is permanent. Agents may bin untouched junk, but a ticket the
  // team has already answered is real history: only admins can destroy that.
  if (!isAdmin(auth.role)) {
    // The opening message doesn't count: agents open tickets on a customer's behalf.
    const answered = await ws.first(
      `SELECT 1 FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND author_type = 'agent' AND public = 1
         AND id != (SELECT id FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at, rowid LIMIT 1) LIMIT 1`,
      ticket.id,
    );
    if (answered) return renderTicket(c, ticket, { error: 'This ticket already has replies from the team. Ask an admin to delete it.', status: 403 });
    // Splitting and merging move messages between tickets (a split-off reply
    // becomes an "opening message", merged-in replies can become internal
    // notes), so the check above can't vouch for a ticket that took part in
    // either. Such history is the team's work too: an admin decides.
    // The activity log is asked as well as the links: a link disappears when
    // the ticket on its other end is deleted, the ticket's own log does not.
    const reshaped =
      (await ws.first(
        "SELECT 1 FROM ticket_links WHERE workspace_id = ?1 AND (ticket_id = ?2 OR other_id = ?2) AND kind IN ('merged_into', 'split_from') LIMIT 1",
        ticket.id,
      )) ?? (await ws.first("SELECT 1 FROM audit_log WHERE workspace_id = ?1 AND ticket_id = ?2 AND action IN ('merge', 'split') LIMIT 1", ticket.id));
    if (reshaped) return renderTicket(c, ticket, { error: 'This ticket was split or merged, so it may hold replies from the team. Ask an admin to delete it.', status: 403 });
  }
  const pattern = !email ? null : block === 'domain' ? `@${email.split('@')[1]}` : block === 'address' ? email : null;
  const refusal = pattern ? await blockRefusal(ws, pattern) : null;
  if (refusal) return renderTicket(c, ticket, { error: refusal, status: 400 });
  if (pattern) await blockSender(ws, pattern, auth.user.id);
  await deleteTickets(c.env, ws, [ticket.id], { deps: depsFrom(c), reason: 'spam' });
  await auditStmt(ws, null, agentActor(auth), 'ticket.spam', `#${ticket.number}${pattern ? `, blocked ${pattern}` : ''}`).run();
  return c.redirect('/tickets?spam=1', 303);
});

// --- Custom fields -----------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/fields', async (c) => {
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const fields = await listFields(ws);
  const before = await fieldValues(ws, ticket.id);
  const err = await saveFieldValues(ws, ticket.id, fieldInputFromForm(await c.req.parseBody(), fields), fields, agentActor(c.get('auth')));
  if (err) return renderTicket(c, ticket, { error: err + '.', status: 400 });
  // A field change is an update too: let update rules see it.
  await runRules(depsFrom(c), ws, c.get('auth').workspace, ticket, 'updated', null, { ticket, fields: before });
  return c.redirect(`/tickets/${ticket.number}?fields=1`, 303);
});

// --- Snooze ------------------------------------------------------------------

tickets.post('/tickets/:n{[0-9]+}/snooze', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const ticket = await loadTicket(ws, c.req.param('n'));
  if (!ticket) return c.notFound();
  const b = await c.req.parseBody();
  if (str(b['action']) === 'unsnooze') {
    await unsnooze(depsFrom(c), ws, auth.workspace, ticket, agentActor(auth));
    return c.redirect(`/tickets/${ticket.number}`, 303);
  }
  if (ticket.status === 'solved' || ticket.status === 'closed') return renderTicket(c, ticket, { error: 'Solved and closed tickets cannot be snoozed.', status: 400 });
  const until = snoozeUntil(str(b['preset']), Date.now(), workspaceTimeZone(auth.workspace));
  if (!until) return renderTicket(c, ticket, { error: 'Choose how long to snooze.', status: 400 });
  await snoozeTicket(depsFrom(c), ws, auth.workspace, ticket, until, agentActor(auth));
  return c.redirect(`/tickets/${ticket.number}?snoozed=1`, 303);
});

tickets.get('/attachments/:id', async (c) => {
  const ws = c.get('ws');
  const a = await ws.first<{ r2_key: string; filename: string; content_type: string }>(
    'SELECT r2_key, filename, content_type FROM attachments WHERE workspace_id = ?1 AND id = ?2',
    c.req.param('id'),
  );
  if (!a || !c.env.FILES) return c.text('Not found', 404);
  const obj = await c.env.FILES.get(a.r2_key);
  if (!obj) return c.text('Not found', 404);
  return downloadResponse(obj, a.filename, a.content_type);
});

tickets.get('/attachments/:id/preview', async (c) => {
  const a = await c.get('ws').first<{ r2_key: string; content_type: string }>(
    'SELECT r2_key, content_type FROM attachments WHERE workspace_id = ?1 AND id = ?2',
    c.req.param('id'),
  );
  const type = a ? safeContentType(a.content_type) : '';
  if (!a || !PREVIEWABLE.has(type) || !c.env.FILES) return c.text('Not found', 404);
  const obj = await c.env.FILES.get(a.r2_key);
  if (!obj) return c.text('Not found', 404);
  return previewResponse(obj, type);
});

// WebSocket for live updates, proxied to this workspace's Durable Object.
tickets.get('/live', async (c) => {
  if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected WebSocket', 426);
  // WebSocket handshakes aren't covered by CSRF tokens or CORS; refuse other
  // origins so a third-party page can't ride the session (CSWSH).
  const origin = c.req.header('Origin');
  if (origin && origin !== new URL(c.req.url).origin) return c.text('Cross-origin request blocked', 403);
  // Without the Durable Object the client falls back to polling.
  if (!c.env.HUB) return c.text('Live updates unavailable', 503);
  const auth = c.get('auth');
  const stub = c.env.HUB.get(c.env.HUB.idFromName(auth.workspace.id));
  // Rebuild the headers so the browser can't claim another agent's identity.
  const headers = new Headers(c.req.raw.headers);
  headers.set('X-FD-User-Id', auth.user.id);
  headers.set('X-FD-User-Name', encodeURIComponent(auth.user.name));
  const res = await stub.fetch(new Request(c.req.raw.url, { headers }));
  // Re-wrap: the DO's 101 response has immutable headers, and our middleware adds security headers.
  return new Response(null, { status: res.status, webSocket: res.webSocket });
});
