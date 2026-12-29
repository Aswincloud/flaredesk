import { Hono } from 'hono';
import type { AppContext, HonoEnv, WorkspaceRow } from '../lib/context';
import { depsFrom } from '../lib/context';
import { scoped, type Scoped } from '../lib/db';
import { downloadResponse, filesFrom, str, tooLarge } from '../lib/http';
import { sendMail } from '../lib/mailer';
import { createPortalToken, findPortalToken, portalTokenWorkspace, portalUrl, type PortalToken } from '../lib/portal';
import { clientIp, rateLimit } from '../lib/ratelimit';
import { EMAIL_RE, normEmail } from '../lib/text';
import { addMessage, createTicket, fromAddress, getContact, getTicket, MAX_ATTACHMENT_BYTES, updateTicket, type MessageRow, type TicketRow } from '../lib/tickets';
import { workspaceBySlug } from '../lib/workspace';
import { forVisitor, negotiate } from '../lib/i18n';
import { publishedCount } from './kb';
import { t as t_ } from '../lib/i18n';
import { auditStmt } from '../lib/audit';
import { emitWebhook } from '../lib/webhooks';
import { alertBadRating } from '../lib/csat';
import { isBlocked } from '../lib/blocklist';
import { fieldInputFromForm, listFields, normalizeValue } from '../lib/fields';
import { PortalHome, PortalRequestPage, PortalThread, PortalTicket, PublicNotice, WebFormDone, WebFormPage } from '../views/public';
import type { AttachmentRow } from '../views/tickets';
import { widgetScript } from '../lib/widget';
import { brandCss } from '../lib/brand';
import { ssoProviders } from '../lib/sso';
import { chatwootConversation, copyReplyToChatwoot } from '../channels/chatwoot';

/** Public pages speak the visitor's language when we ship it (else the workspace's). */
function visitorWorkspace<T extends { locale: string }>(c: { req: { header(name: string): string | undefined } }, w: T | null): T | null {
  return w ? forVisitor(w, c.req.header('Accept-Language')) : null;
}

export const publicRoutes = new Hono<HonoEnv>();

/** Files and images: nobody reads these as a page. */
const missing = (c: AppContext) => c.text('Not found', 404);

/** No such help desk (or file): a real page in the visitor's language, not a bare line of text. */
const notFound = (c: AppContext) => {
  const lang = negotiate(c.req.header('Accept-Language'), 'en');
  return c.html(<PublicNotice lang={lang} title={t_(lang, 'public.not_found_title')} message={t_(lang, 'public.not_found_body')} />, 404);
};

// ------------------------------------------------------------ web form

publicRoutes.get('/w/:slug/new', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  if (!w) return notFound(c);
  const ws = scoped(c.env.DB, w.id);
  return c.html(<WebFormPage w={w} csrf={c.get('csrf')} hasKb={(await publishedCount(ws)) > 0} fields={await listFields(ws, true)} />);
});

publicRoutes.get('/w/:slug/brand.css', async (c) => {
  const w = await workspaceBySlug(c.env.DB, c.req.param('slug'));
  return c.body(brandCss(w?.brand_color), 200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
});

publicRoutes.get('/w/:slug/logo', async (c) => {
  const w = await workspaceBySlug(c.env.DB, c.req.param('slug'));
  const obj = w?.brand_logo_key && c.env.FILES ? await c.env.FILES.get(w.brand_logo_key) : null;
  if (!obj) return missing(c);
  return c.body(obj.body, 200, {
    'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'X-FD-File': '1',
  });
});

publicRoutes.get('/w/:slug/widget.js', async (c) => {
  const w = await workspaceBySlug(c.env.DB, c.req.param('slug'));
  if (!w) return c.text('// unknown help desk', 404, { 'Content-Type': 'application/javascript; charset=utf-8' });
  return c.body(widgetScript(`${new URL(c.req.url).origin}/w/${w.slug}/new`, w.brand_color ?? null), 200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
    // Loaded by other sites' pages; the outer middleware relaxes CORP for it.
    'X-FD-Embed': '1',
  });
});

publicRoutes.post('/w/:slug/new', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  if (!w) return notFound(c);
  const b = await c.req.parseBody({ all: true });
  const values = { name: str(b['name']).slice(0, 200), email: normEmail(str(b['email'])), subject: str(b['subject']), body: str(b['body']) };
  const csrf = c.get('csrf');
  const ws = scoped(c.env.DB, w.id);
  // Only fields marked public can be set from here.
  const fields = await listFields(ws, true);
  const fieldInput = fieldInputFromForm(b, fields);
  const typedFields = () => Object.fromEntries(Object.entries(fieldInput).map(([k, v]) => [k, typeof v === 'string' ? v : '']));
  if (!(await rateLimit(c.env.DB, w.id, `webform:${clientIp(c.req.raw)}`, 5, 10 * 60 * 1000))) {
    // The whole form comes back, custom fields included, so "try again in a few minutes" costs no retyping.
    return c.html(<WebFormPage w={w} csrf={csrf} values={values} error={t_(w.locale, 'error.rate_limited')} fields={fields} fieldValues={typedFields()} />, 429);
  }
  // Bots that fill the honeypot, and blocked senders, get a convincing success page and nothing else.
  if (str(b['website'])) return c.html(<WebFormDone w={w} number={0} link={`/w/${w.slug}/new`} />);
  if (EMAIL_RE.test(values.email) && (await isBlocked(scoped(c.env.DB, w.id), values.email))) return c.html(<WebFormDone w={w} number={0} link={`/w/${w.slug}/new`} />);
  let error = '';
  if (!EMAIL_RE.test(values.email)) error = t_(w.locale, 'error.email');
  else if (!values.subject) error = t_(w.locale, 'error.subject');
  else if (!values.body) error = t_(w.locale, 'error.body');
  const files = await filesFrom(b['files']);
  if (!error && tooLarge(files)) error = t_(w.locale, 'error.attachments', { mb: MAX_ATTACHMENT_BYTES / 1024 / 1024 });
  for (const f of fields) {
    if (error || !(f.id in fieldInput)) continue;
    const r = normalizeValue(f, fieldInput[f.id]);
    if ('error' in r) error = r.error + '.';
  }
  if (error) {
    return c.html(<WebFormPage w={w} csrf={csrf} values={values} error={error} fields={fields} fieldValues={typedFields()} />, 400);
  }

  const deps = depsFrom(c);
  const { ticket, contact } = await createTicket(deps, ws, w, {
    subject: values.subject,
    body: values.body,
    channel: 'web',
    contact: { email: values.email, name: values.name || null },
    attachments: files,
    actor: { type: 'contact', name: values.name || values.email },
    acknowledge: true,
    fields: { input: fieldInput, defs: fields },
  });
  // Anyone can type any email here, so the on-screen link only opens this one
  // ticket; the full history link goes to the mailbox (auto-acknowledgement).
  const token = await createPortalToken(ws, contact.id, ticket.id);
  return c.html(<WebFormDone w={w} number={ticket.number} link={portalUrl(deps.origin, token)} />);
});

publicRoutes.get('/w/:slug/portal', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  if (!w) return notFound(c);
  return c.html(<PortalRequestPage w={w} csrf={c.get('csrf')} providers={ssoProviders(c.env)} />);
});

publicRoutes.post('/w/:slug/portal', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  if (!w) return notFound(c);
  const b = await c.req.parseBody();
  const email = normEmail(str(b['email']));
  if (!(await rateLimit(c.env.DB, w.id, `portal-link:${clientIp(c.req.raw)}`, 5, 15 * 60 * 1000))) {
    return c.html(<PortalRequestPage w={w} csrf={c.get('csrf')} providers={ssoProviders(c.env)} error={t_(w.locale, 'error.rate_limited')} />, 429);
  }
  if (!EMAIL_RE.test(email)) return c.html(<PortalRequestPage w={w} csrf={c.get('csrf')} providers={ssoProviders(c.env)} error={t_(w.locale, 'error.email')} />, 400);
  const ws = scoped(c.env.DB, w.id);
  const contact = await ws.first<{ id: string }>('SELECT id FROM contacts WHERE workspace_id = ?1 AND email = ?2', email);
  // Same answer whether or not we know the address, so it can't be used to probe for customers.
  if (contact && (await rateLimit(c.env.DB, w.id, `portal-link-to:${email}`, 3, 60 * 60 * 1000))) {
    const deps = depsFrom(c);
    const token = await createPortalToken(ws, contact.id);
    await sendMail(c.env, ws, {
      to: email,
      from: fromAddress(c.env, w),
      subject: t_(w.locale, 'mail.portal_subject', { workspace: w.name }),
      text: `${t_(w.locale, 'mail.hi')}\n\n${t_(w.locale, 'mail.portal_body', { workspace: w.name })}\n\n${portalUrl(deps.origin, token)}\n\n${t_(w.locale, 'mail.portal_ignore')}\n`,
      sensitive: true,
    });
  }
  return c.html(<PortalRequestPage w={w} csrf={c.get('csrf')} providers={ssoProviders(c.env)} sent />);
});

// ------------------------------------------------------------ portal

interface PortalCtx {
  w: WorkspaceRow;
  ws: Scoped;
  tok: PortalToken;
}

async function portal(c: AppContext): Promise<PortalCtx | null> {
  const tok = await findPortalToken(c.env.DB, c.req.param('token') ?? '');
  if (!tok) return null;
  const ws = scoped(c.env.DB, tok.workspace_id);
  const w = visitorWorkspace(c, await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1'));
  return w ? { w, ws, tok } : null;
}

/** A ticket the token may see: it belongs to the token's contact (and is the token's ticket, if restricted). */
async function portalTicket(p: PortalCtx, n: string): Promise<TicketRow | null> {
  if (!/^\d{1,9}$/.test(n)) return null;
  const t = await getTicket(p.ws, Number(n));
  if (!t || t.contact_id !== p.tok.contact_id) return null;
  if (p.tok.ticket_id && p.tok.ticket_id !== t.id) return null;
  return t;
}

/**
 * A portal link that opens nothing. When we still know which help desk issued
 * it (an expired link, kept for a while by the cron for exactly this), the
 * customer gets that desk's page with a button to have a fresh link emailed;
 * otherwise a plain "not valid" page. Either way nothing about the requests
 * behind the link is shown.
 */
async function expired(c: AppContext) {
  const known = await portalTokenWorkspace(c.env.DB, c.req.param('token') ?? '');
  const w = known ? visitorWorkspace(c, await scoped(c.env.DB, known.workspaceId).first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1')) : null;
  if (w && known?.expired) {
    return c.html(
      <PublicNotice
        w={w}
        title={t_(w.locale, 'portal.expired_title')}
        message={t_(w.locale, 'portal.expired_body')}
        action={{ href: `/w/${w.slug}/portal`, label: t_(w.locale, 'portal.new_link') }}
      />,
      404,
    );
  }
  // Never issued, or a working link used for something it doesn't cover (a
  // single-request link asked for the full portal, a blocked sender): a new
  // link would not change that, so none is offered.
  const lang = w?.locale ?? negotiate(c.req.header('Accept-Language'), 'en');
  return c.html(<PublicNotice w={w ?? undefined} lang={lang} title={t_(lang, 'portal.invalid_title')} message={t_(lang, 'portal.invalid_body')} />, 404);
}

/** A valid link asked for a request it may not see (or that is gone). */
function noTicket(c: AppContext, p: PortalCtx) {
  return c.html(
    <PublicNotice
      w={p.w}
      title={t_(p.w.locale, 'portal.no_ticket_title')}
      message={t_(p.w.locale, 'portal.no_ticket_body')}
      // Single-request links have no list to go back to.
      action={p.tok.ticket_id ? undefined : { href: `/p/${c.req.param('token')}`, label: t_(p.w.locale, 'portal.all_requests') }}
    />,
    404,
  );
}

publicRoutes.get('/p/:token', async (c) => {
  const p = await portal(c);
  if (!p) return expired(c);
  if (p.tok.ticket_id) {
    const t = await p.ws.first<{ number: number }>('SELECT number FROM tickets WHERE workspace_id = ?1 AND id = ?2', p.tok.ticket_id);
    return t ? c.redirect(`/p/${c.req.param('token')}/t/${t.number}`, 303) : expired(c);
  }
  const list = await p.ws.all<TicketRow>(
    'SELECT * FROM tickets WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY updated_at DESC LIMIT 100',
    p.tok.contact_id,
  );
  return c.html(<PortalHome w={p.w} token={c.req.param('token')} tickets={list} hasKb={(await publishedCount(scoped(c.env.DB, p.w.id))) > 0} />);
});

/**
 * A new request from a signed-in portal customer. Only full portal links (the
 * emailed sign-in link) qualify: single-ticket links can come from a web form
 * where anyone may have typed the address, so they must not open tickets
 * under that contact.
 */
async function portalRequester(c: AppContext): Promise<{ p: PortalCtx; contact: { id: string; email: string; name: string | null } } | null> {
  const p = await portal(c);
  if (!p || p.tok.ticket_id) return null;
  const contact = await getContact(p.ws, p.tok.contact_id);
  if (!contact?.email || (await isBlocked(p.ws, contact.email))) return null;
  return { p, contact: { id: contact.id, email: contact.email, name: contact.name } };
}

publicRoutes.get('/p/:token/new', async (c) => {
  const r = await portalRequester(c);
  if (!r) return expired(c);
  const ws = scoped(c.env.DB, r.p.w.id);
  const [fields, kb] = await Promise.all([listFields(ws, true), publishedCount(ws)]);
  return c.html(<WebFormPage w={r.p.w} csrf={c.get('csrf')} fields={fields} hasKb={kb > 0} portal={{ token: c.req.param('token'), email: r.contact.email }} />);
});

publicRoutes.post('/p/:token/new', async (c) => {
  const r = await portalRequester(c);
  if (!r) return expired(c);
  const { p, contact } = r;
  const token = c.req.param('token');
  const b = await c.req.parseBody({ all: true });
  const values = { subject: str(b['subject']), body: str(b['body']) };
  const ws = scoped(c.env.DB, p.w.id);
  const fields = await listFields(ws, true);
  const fieldInput = fieldInputFromForm(b, fields);
  const page = (error: string, status: 400 | 429) => {
    const fv = Object.fromEntries(Object.entries(fieldInput).map(([k, v]) => [k, typeof v === 'string' ? v : '']));
    return c.html(<WebFormPage w={p.w} csrf={c.get('csrf')} values={values} error={error} fields={fields} fieldValues={fv} portal={{ token, email: contact.email }} />, status);
  };
  if (!(await rateLimit(c.env.DB, p.w.id, `portal-new:${contact.id}`, 10, 60 * 60 * 1000))) return page(t_(p.w.locale, 'error.rate_limited'), 429);
  let error = '';
  if (!values.subject) error = t_(p.w.locale, 'error.subject');
  else if (values.subject.length > 250) error = t_(p.w.locale, 'error.subject_long', { max: 250 });
  else if (!values.body) error = t_(p.w.locale, 'error.body');
  const files = await filesFrom(b['files']);
  if (!error && tooLarge(files)) error = t_(p.w.locale, 'error.attachments', { mb: MAX_ATTACHMENT_BYTES / 1024 / 1024 });
  for (const f of fields) {
    if (error || !(f.id in fieldInput)) continue;
    const v = normalizeValue(f, fieldInput[f.id]);
    if ('error' in v) error = v.error + '.';
  }
  if (error) return page(error, 400);
  const { ticket } = await createTicket(depsFrom(c), ws, p.w, {
    subject: values.subject,
    body: values.body,
    channel: 'web',
    contact: { email: contact.email, name: contact.name },
    attachments: files,
    actor: { type: 'contact', name: contact.name || contact.email },
    acknowledge: true,
    fields: { input: fieldInput, defs: fields },
  });
  // Full portal links only ever arrive by email, so this requester has proven
  // they own the address: no "unverified sender" warning for agents.
  await ws.run('UPDATE tickets SET requester_verified = 1 WHERE workspace_id = ?1 AND id = ?2', ticket.id);
  return c.redirect(`/p/${token}/t/${ticket.number}`, 303);
});

function publicThread(p: PortalCtx, t: TicketRow) {
  return Promise.all([
    p.ws.all<MessageRow>('SELECT * FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND public = 1 ORDER BY created_at, rowid', t.id),
    p.ws.all<AttachmentRow>(
      `SELECT a.id, a.message_id, a.filename, a.content_type, a.size FROM attachments a
       JOIN messages m ON m.id = a.message_id AND m.workspace_id = a.workspace_id
       WHERE a.workspace_id = ?1 AND a.ticket_id = ?2 AND m.public = 1`,
      t.id,
    ),
  ]);
}

async function renderPortalTicket(c: AppContext, p: PortalCtx, t: TicketRow, extra: { error?: string; notice?: string; draft?: string } = {}, status = 200) {
  const [[messages, attachments], survey] = await Promise.all([
    publicThread(p, t),
    p.ws.first<{ rating: string | null }>('SELECT rating FROM csat_ratings WHERE workspace_id = ?1 AND ticket_id = ?2', t.id),
  ]);
  return c.html(
    <PortalTicket
      survey={survey && (t.status === 'solved' || t.status === 'closed') ? (survey.rating ? 'rated' : 'open') : 'none'}
      w={p.w}
      token={c.req.param('token') ?? ''}
      csrf={c.get('csrf')}
      ticket={t}
      messages={messages}
      attachments={attachments}
      showBack={!p.tok.ticket_id}
      {...extra}
    />,
    status as 200,
  );
}

publicRoutes.get('/p/:token/t/:n', async (c) => {
  const p = await portal(c);
  if (!p) return expired(c);
  const t = await portalTicket(p, c.req.param('n'));
  if (!t) return noTicket(c, p);
  const notice = c.req.query('sent') ? t_(p.w.locale, 'portal.reply_sent') : c.req.query('solved') ? t_(p.w.locale, 'portal.solved_notice') : undefined;
  return renderPortalTicket(c, p, t, notice ? { notice } : {});
});

publicRoutes.get('/p/:token/t/:n/thread', async (c) => {
  const p = await portal(c);
  // 286 tells htmx to stop polling; HX-Reswap keeps the conversation on screen.
  if (!p) return c.body(null, 286 as 200, { 'HX-Reswap': 'none' });
  const t = await portalTicket(p, c.req.param('n'));
  if (!t) return c.body(null, 286 as 200, { 'HX-Reswap': 'none' });
  const count = (await p.ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 AND public = 1', t.id))?.n;
  // Nothing new: an empty 204 keeps the page (and the reader's scroll) as is.
  if (String(count) === c.req.query('n') && t.status !== 'closed') return c.body(null, 204);
  const [messages, attachments] = await publicThread(p, t);
  return c.html(<PortalThread token={c.req.param('token') ?? ''} ticket={t} messages={messages} attachments={attachments} />, t.status === 'closed' ? (286 as 200) : 200);
});

publicRoutes.post('/p/:token/t/:n/reply', async (c) => {
  const p = await portal(c);
  if (!p) return expired(c);
  const t = await portalTicket(p, c.req.param('n'));
  if (!t) return noTicket(c, p);
  if (t.status === 'closed') return renderPortalTicket(c, p, t, { error: t_(p.w.locale, 'portal.closed') }, 400);
  const b = await c.req.parseBody({ all: true });
  const body = str(b['body']);
  const files = await filesFrom(b['files']);
  if (!body) return renderPortalTicket(c, p, t, { error: t_(p.w.locale, 'error.reply_empty') }, 400);
  // A refused reply is handed back in the form: retyping it is how customers give up.
  if (tooLarge(files)) return renderPortalTicket(c, p, t, { error: t_(p.w.locale, 'error.attachments', { mb: MAX_ATTACHMENT_BYTES / 1024 / 1024 }), draft: body }, 400);
  if (!(await rateLimit(c.env.DB, p.w.id, `portal-reply:${p.tok.contact_id}`, 20, 10 * 60 * 1000))) {
    return renderPortalTicket(c, p, t, { error: t_(p.w.locale, 'error.reply_rate'), draft: body }, 429);
  }
  const contact = await getContact(p.ws, t.contact_id);
  // Blocking a sender drops their mail and web forms; a portal link they
  // already hold (valid 30 days) must not stay open as a way to keep writing.
  if (contact?.email && (await isBlocked(p.ws, contact.email))) {
    return renderPortalTicket(c, p, t, { error: t_(p.w.locale, 'error.reply_refused') }, 403);
  }
  const deps = depsFrom(c);
  const { message } = await addMessage(deps, p.ws, p.w, t, {
    body,
    public: true,
    authorType: 'contact',
    actor: { type: 'contact', id: contact?.id ?? null, name: contact?.name ?? contact?.email ?? 'Requester' },
    attachments: files,
  });
  // A ticket handed over from Chatwoot: let the conversation there know (as a
  // private note), after the response, so Chatwoot being slow or down never
  // holds up or fails the customer's reply.
  if (chatwootConversation(t.external_ref) && p.w.chatwoot_api_token) deps.waitUntil(copyReplyToChatwoot(p.w, t, message.body_text));
  return c.redirect(`/p/${c.req.param('token')}/t/${t.number}?sent=1`, 303);
});

// The requester says it's resolved: solve the ticket with a note, so agents see who closed it.
publicRoutes.post('/p/:token/t/:n/solve', async (c) => {
  const p = await portal(c);
  if (!p) return expired(c);
  const t = await portalTicket(p, c.req.param('n'));
  if (!t) return noTicket(c, p);
  if (t.status === 'solved' || t.status === 'closed') return c.redirect(`/p/${c.req.param('token')}/t/${t.number}`, 303);
  const contact = await getContact(p.ws, t.contact_id);
  const actor = { type: 'contact' as const, id: contact?.id ?? null, name: contact?.name ?? contact?.email ?? 'Requester' };
  const deps = depsFrom(c);
  const next = await updateTicket(deps, p.ws, p.w, t, { status: 'solved' }, actor, { silent: true });
  await addMessage(deps, p.ws, p.w, next, { body: 'The requester marked this request as resolved in the portal.', public: false, authorType: 'system', actor });
  return c.redirect(`/p/${c.req.param('token')}/t/${t.number}?solved=1`, 303);
});

// Rating from the portal: same one-rating-per-ticket record as the emailed survey.
publicRoutes.post('/p/:token/t/:n/rate', async (c) => {
  const p = await portal(c);
  if (!p) return expired(c);
  const t = await portalTicket(p, c.req.param('n'));
  if (!t) return noTicket(c, p);
  if (t.status !== 'solved' && t.status !== 'closed') return renderPortalTicket(c, p, t, {}, 400);
  const rating = str((await c.req.parseBody())['rating']);
  if (rating !== 'good' && rating !== 'bad') return renderPortalTicket(c, p, t, { error: t_(p.w.locale, 'csat.choose') }, 400);
  const r = await p.ws.run(
    // A rating also settles any survey still waiting to be emailed.
    'UPDATE csat_ratings SET rating = ?2, rated_at = ?3, send_after = NULL WHERE workspace_id = ?1 AND ticket_id = ?4 AND rated_at IS NULL',
    rating,
    Date.now(),
    t.id,
  );
  if (r.meta.changes) {
    await auditStmt(p.ws, t.id, { type: 'contact', name: 'Requester' }, 'csat', `${rating} (portal)`).run();
    await emitWebhook(depsFrom(c), p.ws, 'csat.rated', { ticket: { id: t.id, number: t.number }, rating, comment: null });
    if (rating === 'bad') await alertBadRating(depsFrom(c), p.ws, p.w, t.id, null);
  }
  return renderPortalTicket(c, p, t, { notice: t_(p.w.locale, 'csat.thanks', { workspace: p.w.name }) });
});

publicRoutes.get('/p/:token/a/:id', async (c) => {
  const p = await portal(c);
  if (!p) return expired(c);
  // Only attachments on public messages of tickets this token may see.
  const a = await p.ws.first<{ r2_key: string; filename: string; content_type: string; ticket_id: string }>(
    `SELECT a.r2_key, a.filename, a.content_type, a.ticket_id FROM attachments a
     JOIN messages m ON m.id = a.message_id AND m.workspace_id = a.workspace_id
     JOIN tickets t ON t.id = a.ticket_id AND t.workspace_id = a.workspace_id
     WHERE a.workspace_id = ?1 AND a.id = ?2 AND m.public = 1 AND t.contact_id = ?3`,
    c.req.param('id'),
    p.tok.contact_id,
  );
  if (!a || (p.tok.ticket_id && p.tok.ticket_id !== a.ticket_id) || !c.env.FILES) return missing(c);
  const obj = await c.env.FILES.get(a.r2_key);
  if (!obj) return missing(c);
  return downloadResponse(obj, a.filename, a.content_type);
});
