import { brandOf, type Brand } from '../lib/brand';
import type { Child } from 'hono/jsx';
import { isAdmin, type AuthInfo } from '../lib/context';
import { t } from '../lib/i18n';
import { Icon, type IconName } from './icons';

export function Csrf({ token }: { token: string }) {
  return <input type="hidden" name="_csrf" value={token} />;
}

/** Which entry of the sidebar's ticket group is current. */
export type TicketNav = 'inbox' | 'mine' | 'unassigned' | 'overdue' | 'board';

interface LayoutProps {
  title: string;
  csrf: string;
  auth?: AuthInfo | undefined;
  children: Child;
  live?: boolean;
  nav?: 'tickets' | 'settings' | 'reports' | 'kb' | 'contacts' | 'notifications' | 'overview';
  /** Current entry in the sidebar's ticket group (defaults to the inbox). */
  sub?: TicketNav | undefined;
  notice?: string | undefined;
  /** Ticket number on a ticket page, so live updates for other tickets are ignored. */
  ticket?: number;
}

function Head({ title, brand, description, noindex }: { title: string; brand?: Brand | undefined; description?: string | undefined; noindex?: boolean | undefined }) {
  return (
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="color-scheme" content="light dark" />
      {/* htmx must not inject inline <style>: the CSP forbids it. */}
      <meta name="htmx-config" content='{"includeIndicatorStyles":false,"allowEval":false}' />
      <title>{title} · flaredesk</title>
      {description ? <meta name="description" content={description} /> : null}
      {/* Portal pages also send X-Robots-Tag; the tag covers saved copies and crawlers that only read HTML. */}
      {noindex ? <meta name="robots" content="noindex" /> : null}
      <link rel="icon" href="/static/favicon.svg" type="image/svg+xml" />
      <link rel="manifest" href="/manifest.webmanifest" />
      <meta name="theme-color" content="#f6f6f7" media="(prefers-color-scheme: light)" />
      <meta name="theme-color" content="#0e0e10" media="(prefers-color-scheme: dark)" />
      <link rel="apple-touch-icon" href="/static/favicon.svg" />
      {/* The Latin subset is used on every page; fetching it early avoids a flash of the fallback font. */}
      <link rel="preload" href="/static/fonts/inter-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin="" />
      <link rel="stylesheet" href="/static/app.css" />
      {brand?.color ? <link rel="stylesheet" href={`/w/${brand.slug}/brand.css?v=${brand.version}`} /> : null}
      <script src="/static/htmx.min.js" defer></script>
      <script src="/static/app.js" defer></script>
    </head>
  );
}

function SideLink({ href, icon, label, active, count }: { href: string; icon: IconName; label: string; active: boolean; count?: string }) {
  return (
    <li>
      <a href={href} class={active ? 'active' : ''} aria-current={active ? 'page' : undefined}>
        <Icon name={icon} />
        <span>{label}</span>
        {/* Filled in by app.js from /tickets/counts, so every page shows queue sizes without a query per render. */}
        {count ? <span class={`count${count === 'overdue' ? ' hot' : ''}`} data-count={count}></span> : null}
      </a>
    </li>
  );
}

function Sidebar({ auth, csrf, nav, sub }: { auth: AuthInfo; csrf: string; nav: LayoutProps['nav']; sub: TicketNav | undefined }) {
  const tickets = nav === 'tickets';
  const collab = auth.role === 'collaborator';
  const who = `${auth.user.name} · ${auth.user.email} (${auth.role})${auth.user.away ? ' · away' : ''}`;
  return (
    <aside class="sidebar" id="sidebar" aria-label="Sidebar">
      <div class="sidebar-head">
        <a class="brand" href="/tickets">
          <img src="/static/favicon.svg" alt="" width="28" height="28" />
          <span class="brand-text">
            <span class="ws-name">{auth.workspace.name}</span>
            <span class="brand-product">flaredesk</span>
          </span>
        </a>
        <a class="icon-btn sidebar-close" href="#main" data-nav-close>
          <Icon name="x" size={18} />
          <span class="sr-only">Close menu</span>
        </a>
      </div>
      <nav class="side-nav" aria-label="Main">
        <ul>
          <SideLink href="/overview" icon="home" label="Overview" active={nav === 'overview'} />
          <SideLink href="/tickets" icon="inbox" label="Inbox" active={tickets && (sub ?? 'inbox') === 'inbox'} count="active" />
          <SideLink href="/tickets?assignee=me" icon="user" label="Mine" active={tickets && sub === 'mine'} count="mine" />
          <SideLink href="/tickets?assignee=none" icon="circle-dashed" label="Unassigned" active={tickets && sub === 'unassigned'} count="unassigned" />
          <SideLink href="/tickets?q=is%3Aoverdue&sort=due&dir=asc" icon="alarm" label="Overdue" active={tickets && sub === 'overdue'} count="overdue" />
          <SideLink href="/tickets/board" icon="board" label="Board" active={tickets && sub === 'board'} />
        </ul>
        {collab ? null : (
          <div>
            <div class="side-label" aria-hidden="true">
              Workspace
            </div>
            <ul>
              <SideLink href="/contacts" icon="users" label="Contacts" active={nav === 'contacts'} />
              <SideLink href="/kb" icon="book" label="Help center" active={nav === 'kb'} />
              <SideLink href="/reports" icon="chart" label="Reports" active={nav === 'reports'} />
              {isAdmin(auth.role) ? <SideLink href="/settings" icon="settings" label="Settings" active={nav === 'settings'} /> : null}
            </ul>
          </div>
        )}
      </nav>
      <div class="sidebar-foot">
        <a class="side-user" href="/account" title={who}>
          <span class={`avatar lg ${auth.user.away ? 'away' : ''}`} aria-hidden="true">
            {initials(auth.user.name)}
          </span>
          <span class="side-user-text">
            <strong>{auth.user.name}</strong>
            <span>{auth.user.away ? 'Away' : auth.role}</span>
          </span>
        </a>
        <form method="post" action="/logout" class="inline">
          <Csrf token={csrf} />
          <button class="icon-btn" type="submit" title={`Log out (signed in as ${auth.user.email})`}>
            <Icon name="logout" />
            <span class="sr-only">Log out</span>
          </button>
        </form>
      </div>
    </aside>
  );
}

function Topbar({ auth, nav }: { auth: AuthInfo; nav: LayoutProps['nav'] }) {
  const who = `${auth.user.name} · ${auth.user.email} (${auth.role})${auth.user.away ? ' · away' : ''}`;
  return (
    <header class="topbar">
      {/* A real link to #sidebar: the drawer opens via :target even before app.js loads. */}
      <a class="icon-btn menu-btn" href="#sidebar" data-nav-open>
        <Icon name="menu" size={18} />
        <span class="sr-only">Open menu</span>
      </a>
      <button type="button" class="search-trigger" data-palette-open title="Jump to a ticket or page (Ctrl/⌘ K)">
        <Icon name="search" />
        <span>Search or jump to…</span>
        <kbd aria-hidden="true">⌘K</kbd>
      </button>
      <span class="topbar-spacer"></span>
      <span id="live-status" class="live-dot" title="Live updates" aria-hidden="true"></span>
      {auth.role === 'collaborator' ? null : (
        <a class="button small-btn" href="/tickets/new" title="Create a ticket (c)">
          <Icon name="plus" size={14} />
          <span class="new-label">New ticket</span>
        </a>
      )}
      <button type="button" class="icon-btn" data-shortcuts-open title="Keyboard shortcuts (?)">
        <Icon name="keyboard" />
        <span class="sr-only">Keyboard shortcuts</span>
      </button>
      <a href="/notifications" class={`icon-btn bell ${nav === 'notifications' ? 'active' : ''}`} title="Notifications" aria-current={nav === 'notifications' ? 'page' : undefined}>
        <Icon name="bell" />
        {auth.unread ? <span class="bell-count">{auth.unread > 99 ? '99+' : auth.unread}</span> : null}
        <span class="sr-only">Notifications{auth.unread ? ` (${auth.unread} unread)` : ''}</span>
      </a>
      <a class={`avatar ${auth.user.away ? 'away' : ''}`} href="/account" title={who}>
        <span aria-hidden="true">{initials(auth.user.name)}</span>
        <span class="sr-only">Your account</span>
      </a>
    </header>
  );
}

export function Layout({ title, csrf, auth, children, live, nav, sub, notice, ticket }: LayoutProps) {
  if (!auth) {
    // Signed-out pages (login, setup, invites, errors): one centred card under the logo.
    return (
      <html lang="en">
        <Head title={title} />
        <body class="auth" hx-headers={JSON.stringify({ 'X-CSRF-Token': csrf })}>
          <a class="skip" href="#main">
            Skip to content
          </a>
          <header>
            <span class="brand auth-brand">
              <img src="/static/favicon.svg" alt="" width="32" height="32" /> flaredesk
            </span>
          </header>
          <main id="main">
            {notice ? (
              <p class="flash notice" role="status">
                {notice}
              </p>
            ) : null}
            {children}
          </main>
          <p class="auth-foot">Open-source helpdesk on Cloudflare Workers</p>
          <div id="toasts" class="toasts" role="status" aria-live="polite"></div>
        </body>
      </html>
    );
  }
  return (
    <html lang="en">
      <Head title={title} />
      <body class="app" hx-headers={JSON.stringify({ 'X-CSRF-Token': csrf })} data-live={live ? '1' : undefined} data-ticket={ticket ? String(ticket) : undefined} data-me={auth.user.id}>
        <a class="skip" href="#main">
          Skip to content
        </a>
        <Sidebar auth={auth} csrf={csrf} nav={nav} sub={sub} />
        <a class="sidebar-backdrop" href="#main" data-nav-close tabindex={-1} aria-hidden="true"></a>
        <div class="shell">
          <Topbar auth={auth} nav={nav} />
          <main id="main">
            {notice ? (
              <p class="flash notice" role="status">
                {notice}
              </p>
            ) : null}
            {children}
          </main>
        </div>
        <div id="toasts" class="toasts" role="status" aria-live="polite"></div>
        <ShortcutHelp />
        <CommandPalette />
      </body>
    </html>
  );
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const s = parts.length > 1 ? parts[0]![0]! + parts[parts.length - 1]![0]! : (parts[0] ?? '?').slice(0, 2);
  return s.toUpperCase();
}

const SHORTCUTS: [string, string][] = [
  ['j / k', 'Next / previous ticket in the list'],
  ['o or Enter', 'Open the selected ticket'],
  ['x', 'Select the ticket for bulk actions'],
  ['/', 'Search tickets'],
  ['r', 'Reply to the requester'],
  ['n', 'Write an internal note'],
  ['a', 'Assign the ticket to me'],
  ['s', 'Mark the ticket solved'],
  ['Ctrl/⌘ + Enter', 'Send the reply or note'],
  ['g then t', 'Go to tickets'],
  ['c', 'Create a ticket'],
  ['Esc', 'Leave the current field'],
  ['?', 'Show this help'],
  ['Ctrl/⌘ K', 'Jump to a ticket or page'],
  ['/ in composer', 'Insert a macro (type to filter)'],
  ['@ in a note', 'Mention a teammate'],
  ['Paste an image', 'Attach it to the message'],
];

/** Ctrl/Cmd+K: type a ticket number, words from a subject, or a page name. app.js fills the list. */
function CommandPalette() {
  return (
    <dialog id="palette" class="dialog palette" aria-labelledby="palette-title">
      <h2 id="palette-title" class="sr-only">
        Jump to
      </h2>
      <label>
        <span class="sr-only">Search tickets and pages</span>
        <input id="palette-input" type="search" autocomplete="off" placeholder="Ticket #, subject or page…" role="combobox" aria-controls="palette-list" aria-autocomplete="list" aria-expanded="false" />
      </label>
      <ul id="palette-list" role="listbox" class="palette-list"></ul>
      <p class="muted small">
        <kbd>↑</kbd> <kbd>↓</kbd> to move · <kbd>Enter</kbd> to open · <kbd>Esc</kbd> to close
      </p>
    </dialog>
  );
}

/** Native <dialog>: focus trapping and Esc-to-close come for free and it needs no inline script. */
function ShortcutHelp() {
  return (
    <dialog id="shortcut-help" class="dialog" aria-labelledby="shortcut-help-title">
      <h2 id="shortcut-help-title">Keyboard shortcuts</h2>
      <table class="list">
        <tbody>
          {SHORTCUTS.map(([k, d]) => (
            <tr>
              <td>
                <kbd>{k}</kbd>
              </td>
              <td>{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <form method="dialog" class="dialog-actions">
        <button type="submit" class="secondary">
          Close
        </button>
      </form>
    </dialog>
  );
}

export function PublicLayout({
  title,
  children,
  csrf,
  lang,
  w,
  description,
  noindex,
}: {
  title: string;
  children: Child;
  csrf?: string;
  lang?: string;
  w?: Parameters<typeof brandOf>[0];
  description?: string;
  /** Portal pages: behind a secret link, never to be indexed. */
  noindex?: boolean;
}) {
  const brand = w ? brandOf(w) : undefined;
  return (
    <html lang={lang ?? 'en'}>
      <Head title={title} brand={brand} description={description} noindex={noindex} />
      <body class="public" hx-headers={csrf ? JSON.stringify({ 'X-CSRF-Token': csrf }) : undefined}>
        {brand ? (
          <header class="public-brand narrow">
            {brand.logo ? (
              <img src={`/w/${brand.slug}/logo?v=${brand.version}`} alt={brand.name} height={40} />
            ) : (
              <span class="public-name">
                <span class="public-mark" aria-hidden="true">
                  {brand.name.trim().slice(0, 1).toUpperCase()}
                </span>
                {brand.name}
              </span>
            )}
          </header>
        ) : null}
        <main id="main" class="narrow">
          {children}
        </main>
        <footer class="muted small center">{t(lang, 'footer.powered')}</footer>
      </body>
    </html>
  );
}

/**
 * Initials in a coloured circle. The colour comes from a class picked by a
 * hash of the name (the CSP forbids inline styles), so a person keeps the
 * same colour everywhere.
 */
export function Avatar({ name }: { name: string | null | undefined }) {
  const n = (name ?? '').trim();
  if (!n) return null;
  const parts = n.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/);
  const initials = ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '')).toUpperCase() || n[0]!.toUpperCase();
  let h = 0;
  for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <span class={`avatar av-${h % 8}`} aria-hidden="true">
      {initials}
    </span>
  );
}

export function Flash({ error, notice }: { error?: string | undefined; notice?: string | undefined }) {
  return (
    <>
      {error ? (
        <p class="flash error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p class="flash notice" role="status">
          {notice}
        </p>
      ) : null}
    </>
  );
}

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/**
 * UTC on the server; app.js rewrites it to the viewer's local time. With
 * `rel`, lists show a compact "2h ago" instead and keep the full date as a
 * tooltip.
 */
export function Time({ ms, rel }: { ms: number | null | undefined; rel?: boolean }) {
  if (!ms) return null;
  return (
    <time datetime={new Date(ms).toISOString()} data-rel={rel ? '1' : undefined}>
      {fmtTime(ms)}
    </time>
  );
}

export function relTime(ms: number, nowMs = Date.now()): string {
  const d = ms - nowMs;
  const abs = Math.abs(d);
  const m = Math.round(abs / 60000);
  const txt = m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
  return d >= 0 ? `in ${txt}` : `${txt} ago`;
}
