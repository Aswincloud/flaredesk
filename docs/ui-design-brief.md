# UI design brief

The brief behind the current UI (December 2026 redesign), kept for contributors
as a record of the design direction and its constraints.

Goal: make flaredesk look and feel like a **modern, professional SaaS helpdesk** —
the calm, dense-but-readable polish of Linear, Front, Height or Plain — so a team
evaluating helpdesks trusts it on first sight. Same features, same routes, same
behaviour; a new visual system and better layouts.

## Constraints (must hold)

- Stack unchanged: Hono JSX server rendering + htmx + the hand-written CSS in
  `public/static/app.css` (no Tailwind/build step, no SPA framework, no CDN — the
  CSP is `'self'` only, so any font or icon must be bundled under `public/static`).
- No behaviour changes: every route, form field name, htmx attribute and test
  keeps working. `npm test` (305 tests) and `npm run typecheck` stay green on
  every commit. If a test asserts markup you change, update it only when the
  behaviour it protects is unchanged.
- Accessibility stays at least as good: WCAG AA contrast in light and dark,
  visible focus rings, labels, keyboard shortcuts keep working.
- Works at phone width (375px) through wide desktop (1440px+).

## Design direction

1. **Design tokens** at the top of `app.css`: neutral scale (zinc/slate-like),
   one brand accent (Cloudflare-adjacent orange or a confident indigo — pick one
   and justify it in docs/decisions.md), semantic colours (success, warning, danger,
   info), radii, shadows (subtle), spacing scale (4px base), type scale. Full
   dark theme via `prefers-color-scheme` plus the existing toggle if any.
2. **Typography:** bundle a variable font (Inter or similar, OFL licence) as
   woff2 under `public/static/fonts`, with `font-display: swap` and a system
   fallback; tabular numerals in tables and counters.
3. **App shell:** a left sidebar (workspace switcher/name, primary nav with
   icons and counts — Inbox/Mine/Unassigned/views — then Reports, Knowledge
   base, Settings), a slim top bar (search / command palette trigger, new
   ticket, user menu). Collapsible on mobile.
4. **Icons:** one consistent inline-SVG icon set (e.g. Lucide, ISC licence),
   bundled, not hot-linked.
5. **Ticket list:** clean table/list with status and priority pills, SLA
   badges, assignee avatars (initials), relative times, hover/selected states,
   sticky filter bar, good empty state.
6. **Ticket view:** three columns on desktop (conversation | composer below it |
   details sidebar), chat-like message bubbles distinguishing customer, agent
   and internal notes (notes clearly tinted), sticky composer with tabs
   (Reply / Note), attachments as chips.
7. **Forms & settings:** consistent inputs, buttons (primary/secondary/ghost/
   danger, sizes), cards, tabs, toasts, modals, tables.
8. **Public pages** (login, setup, customer portal, web form, knowledge base,
   help widget): polished, branded, centred cards — the first thing a prospect
   sees.
9. **Reports & board:** tidy cards and charts using the tokens.

## Process

1. Take **before** screenshots of the main pages (light + dark, desktop + phone)
   with Playwright/Chrome (installed: `~/.cache/ms-playwright`, `/usr/bin/google-chrome`)
   against `wrangler dev` with sample data → `docs/screenshots/before/`.
   Look at them (Read the PNGs) before designing.
2. Build the design system first, then page by page. After each page, screenshot
   it and look at it critically; iterate until it looks genuinely professional.
3. Small commits, tests + typecheck green, `git pull --rebase origin main`, push.
4. When done: **after** screenshots in `docs/screenshots/after/`, update the
   README with a screenshots section, redeploy the demo and smoke-test it
   (`npm run smoke`).

## Progress (kept current by the revamp run)

- [x] Before screenshots (`docs/screenshots/before/`, script: `scripts/screenshots.mjs`)
- [x] Bundled assets: Inter variable woff2 (`public/static/fonts`), Lucide icon data (`src/views/icons-data.ts`)
- [x] Design tokens + base components in `app.css` (light + dark; 44 token pairs checked for AA contrast)
- [x] App shell: sidebar with live counts + slim top bar, mobile drawer (works without JS)
- [x] Ticket list (pills, avatars, relative times, sticky filters, empty state; fixed layout on phones)
- [x] Ticket view (bubbles, composer tabs, attachment chips, details sidebar)
- [x] Forms, settings (side navigation), tables, toasts, dialogs, command palette
- [x] Public pages (login, setup, portal, web form, help center, widget button)
- [x] Reports, overview, board
- [x] After screenshots (`docs/screenshots/after/`), README section, redeploy + smoke

Left for a later pass (not in the brief's must-haves): a manual light/dark
toggle (none existed; the theme follows the system), review in Firefox/Safari
(only Chrome was used), and a page-by-page automated contrast audit.

