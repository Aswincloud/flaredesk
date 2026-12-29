import type { WorkspaceRow } from '../lib/context';
import type { MessageRow, TicketRow } from '../lib/tickets';
import { Csrf, Flash, PublicLayout, Time } from './layout';
import { translator, type MessageKey } from '../lib/i18n';
import type { FieldRow } from '../lib/fields';
import { FieldInputs } from './settings';
import { StatusBadge, Thread, type AttachmentRow } from './tickets';
import type { SsoProvider } from '../lib/sso';
import { SsoLinks } from './sso';

export function WebFormPage({
  w,
  csrf,
  error,
  values,
  hasKb,
  fields = [],
  fieldValues = {},
  portal,
}: {
  w: WorkspaceRow;
  csrf: string;
  error?: string;
  values?: Record<string, string>;
  hasKb?: boolean;
  fields?: FieldRow[];
  fieldValues?: Record<string, string>;
  /** A signed-in portal customer: no name/email to type, the request is theirs. */
  portal?: { token: string; email: string };
}) {
  const v = values ?? {};
  const tr = translator(w.locale);
  return (
    <PublicLayout title={tr('webform.title', { workspace: w.name })} csrf={csrf} lang={w.locale} w={w} noindex={!!portal}>
      <section class="card">
        <h1>{tr('webform.title', { workspace: w.name })}</h1>
        <p class="muted">{tr('webform.intro')}</p>
        <Flash error={error} />
        <form method="post" action={portal ? `/p/${portal.token}/new` : `/w/${w.slug}/new`} class="stack" enctype="multipart/form-data">
          <Csrf token={csrf} />
          {portal ? (
            <p class="muted small">{tr('portal.signed_in_as', { email: portal.email })}</p>
          ) : (
            <>
              <label>
                {tr('webform.name')} <input name="name" autocomplete="name" value={v['name'] ?? ''} />
              </label>
              <label>
                {tr('webform.email')} <input name="email" type="email" autocomplete="email" required value={v['email'] ?? ''} />
              </label>
            </>
          )}
          <label>
            {tr('webform.subject')}{' '}
            <input
              name="subject"
              id="subject"
              required
              maxlength={250}
              value={v['subject'] ?? ''}
              {...(hasKb ? { 'hx-get': `/w/${w.slug}/kb-suggest`, 'hx-trigger': 'keyup changed delay:500ms', 'hx-target': '#kb-suggest', 'hx-swap': 'innerHTML' } : {})}
            />
          </label>
          {hasKb ? <div id="kb-suggest" aria-live="polite"></div> : null}
          <label>
            {tr('webform.body')} <textarea name="body" rows={7} required>{v['body'] ?? ''}</textarea>
          </label>
          <FieldInputs fields={fields} values={fieldValues} />
          <label>
            {tr('webform.attachments')} <span class="muted small">{tr('webform.attachments_hint')}</span>
            <input type="file" name="files" multiple />
          </label>
          {/* Honeypot: invisible to people, irresistible to bots. */}
          <label class="hp" aria-hidden="true">
            Website <input name="website" tabindex={-1} autocomplete="off" />
          </label>
          <button type="submit">{tr('webform.submit')}</button>
        </form>
      </section>
      <p class="center small">
        {hasKb ? (
          <>
            <a href={`/w/${w.slug}/kb`}>{tr('webform.browse_kb')}</a> ·{' '}
          </>
        ) : null}
        <a href={`/w/${w.slug}/portal`}>{tr('webform.portal_link')}</a>
      </p>
    </PublicLayout>
  );
}

export function WebFormDone({ w, number, link }: { w: WorkspaceRow; number: number; link: string }) {
  const tr = translator(w.locale);
  return (
    <PublicLayout title={tr('webform.done_title')} lang={w.locale} w={w}>
      <section class="card">
        <h1>{tr('webform.done_title')}</h1>
        <p>{tr('webform.done_number', { number: `#${number}`, workspace: w.name })}</p>
        <p>
          {tr('webform.done_follow')} <a href={link}>{link}</a>
        </p>
        <p class="muted small">{tr('webform.done_private')}</p>
      </section>
    </PublicLayout>
  );
}

/**
 * A dead end on a customer-facing page (expired link, unknown help desk,
 * request not found): branded when the workspace is known, in the visitor's
 * language, and with a way forward whenever there is one.
 */
export function PublicNotice({
  w,
  lang,
  title,
  message,
  action,
}: {
  w?: WorkspaceRow | undefined;
  lang?: string | undefined;
  title: string;
  message: string;
  action?: { href: string; label: string } | undefined;
}) {
  return (
    <PublicLayout title={title} lang={w?.locale ?? lang} w={w} noindex>
      <section class="card center">
        <h1>{title}</h1>
        <p class="muted">{message}</p>
        {action ? (
          <p>
            <a class="button" href={action.href}>
              {action.label}
            </a>
          </p>
        ) : null}
      </section>
    </PublicLayout>
  );
}

export function PortalRequestPage({ w, csrf, sent, error, providers = [] }: { w: WorkspaceRow; csrf: string; sent?: boolean; error?: string; providers?: SsoProvider[] }) {
  const tr = translator(w.locale);
  return (
    <PublicLayout title={tr('portal.title', { workspace: w.name })} csrf={csrf} lang={w.locale} w={w} noindex>
      <section class="card">
        <h1>{tr('portal.title', { workspace: w.name })}</h1>
        <Flash error={error} notice={sent ? tr('portal.sent') : undefined} />
        <SsoLinks
          providers={providers}
          href={(p) => `/w/${w.slug}/portal/sso/${p}`}
          label={(provider) => tr('portal.sso_continue', { provider })}
          divider={tr('portal.sso_or_email')}
        />
        <form method="post" action={`/w/${w.slug}/portal`} class="stack">
          <Csrf token={csrf} />
          <label>
            {tr('webform.email')} <input name="email" type="email" required autocomplete="email" />
          </label>
          <button type="submit">{tr('portal.email_me')}</button>
        </form>
      </section>
    </PublicLayout>
  );
}

export function PortalHome({ w, token, tickets, hasKb }: { w: WorkspaceRow; token: string; tickets: TicketRow[]; hasKb?: boolean }) {
  const tr = translator(w.locale);
  return (
    <PublicLayout title={tr('portal.title', { workspace: w.name })} lang={w.locale} w={w} noindex>
      <h1>{tr('portal.title', { workspace: w.name })}</h1>
      {tickets.length === 0 ? (
        <div class="empty">{tr('portal.none')}</div>
      ) : (
        <table class="list">
          <thead>
            <tr>
              <th>#</th>
              <th>{tr('portal.col_subject')}</th>
              <th>{tr('portal.col_status')}</th>
              <th class="hide-sm">{tr('portal.col_updated')}</th>
            </tr>
          </thead>
          <tbody>
            {tickets.map((t) => (
              <tr>
                <td>{t.number}</td>
                <td>
                  <a href={`/p/${token}/t/${t.number}`}>{t.subject}</a>
                </td>
                <td>
                  <StatusBadge status={publicStatus(t.status)} label={tr(`status.${publicStatus(t.status)}` as MessageKey)} />
                </td>
                <td class="hide-sm muted">
                  <Time ms={t.updated_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p class="center small">
        {hasKb ? (
          <>
            <a href={`/w/${w.slug}/kb`}>{tr('portal.help_center')}</a> ·{' '}
          </>
        ) : null}
        <a href={`/p/${token}/new`}>{tr('portal.new_request')}</a>
      </p>
    </PublicLayout>
  );
}

/** Customers don't need our internal workflow states. */
export function publicStatus(s: string): string {
  return s === 'on_hold' ? 'open' : s;
}

/**
 * The customer's view of the conversation. While the ticket is open it polls
 * for new replies, so a customer who just used the web form or help button
 * sees the agent's answer arrive without reloading (a lightweight live chat).
 */
export function PortalThread(p: { token: string; ticket: TicketRow; messages: MessageRow[]; attachments: AttachmentRow[] }) {
  const live = p.ticket.status !== 'closed';
  return (
    <div
      id="portal-thread"
      aria-live="polite"
      hx-get={live ? `/p/${p.token}/t/${p.ticket.number}/thread?n=${p.messages.length}` : undefined}
      hx-trigger={live ? 'every 15s' : undefined}
      hx-swap="outerHTML"
    >
      <Thread messages={p.messages} attachments={p.attachments} attachmentBase={`/p/${p.token}/a`} />
    </div>
  );
}

export function PortalTicket(p: {
  w: WorkspaceRow;
  token: string;
  csrf: string;
  ticket: TicketRow;
  messages: MessageRow[];
  attachments: AttachmentRow[];
  showBack: boolean;
  error?: string;
  notice?: string;
  /** The reply the customer typed when it was refused (file too large, rate limit), so it isn't lost. */
  draft?: string;
  /** CSAT state for this ticket: offer the rating inline while it's open. */
  survey?: 'none' | 'open' | 'rated';
}) {
  const t = p.ticket;
  const tr = translator(p.w.locale);
  return (
    <PublicLayout title={`#${t.number} ${t.subject}`} csrf={p.csrf} lang={p.w.locale} w={p.w} noindex>
      {p.showBack ? (
        <p class="small">
          <a href={`/p/${p.token}`}>{tr('portal.all_requests')}</a>
        </p>
      ) : null}
      <h1>
        <span class="muted">#{t.number}</span> {t.subject}
      </h1>
      <p class="meta">
        <StatusBadge status={publicStatus(t.status)} label={tr(`status.${publicStatus(t.status)}` as MessageKey)} />
      </p>
      <Flash error={p.error} notice={p.notice} />
      <PortalThread token={p.token} ticket={t} messages={p.messages} attachments={p.attachments} />
      {t.status === 'closed' ? (
        <p class="muted">
          {tr('portal.closed')} <a href={`/w/${p.w.slug}/new`}>{tr('portal.open_new')}</a> {tr('portal.closed_tail')}
        </p>
      ) : (
        <form class="composer stack" method="post" action={`/p/${p.token}/t/${t.number}/reply`} enctype="multipart/form-data">
          <Csrf token={p.csrf} />
          <label>
            {tr('portal.add_reply')} <textarea name="body" rows={5} required>{p.draft ?? ''}</textarea>
          </label>
          <label>
            {tr('webform.attachments')} <input type="file" name="files" multiple />
          </label>
          <button type="submit">{tr('portal.send_reply')}</button>
        </form>
      )}
      {p.survey === 'open' ? (
        <form method="post" action={`/p/${p.token}/t/${t.number}/rate`} class="card center portal-rate">
          <Csrf token={p.csrf} />
          <p>
            <strong>{tr('csat.title')}</strong>
          </p>
          <div class="row-tight">
            <button type="submit" name="rating" value="good" class="secondary">
              👍 {tr('mail.csat_good')}
            </button>
            <button type="submit" name="rating" value="bad" class="secondary">
              👎 {tr('mail.csat_bad')}
            </button>
          </div>
        </form>
      ) : null}
      {t.status !== 'closed' && t.status !== 'solved' ? (
        <form method="post" action={`/p/${p.token}/t/${t.number}/solve`} class="center portal-solve">
          <Csrf token={p.csrf} />
          <button type="submit" class="secondary">
            {tr('portal.mark_solved')}
          </button>
        </form>
      ) : null}
    </PublicLayout>
  );
}
