# Architecture

```
                ┌───────────────────────── Cloudflare Worker (Hono) ─────────────────────────┐
 browser ──────▶│ fetch(): agent UI (JSX + htmx), /api/v1, portal, web form, help center,    │
                │          CSAT pages, /integrations/chatwoot                                 │
 Email Routing ▶│ email(): postal-mime → ticket / message (threading, CC, blocklist)          │
 Cron */5 ─────▶│ scheduled(): SLA breaches, auto-close, snooze wake-ups, webhook retries,    │
                │              housekeeping                                                   │
                └──────┬──────────────┬───────────────────┬─────────────────────┬────────────┘
                       │              │                   │                     │
                    D1 (SQL +      R2 (files)     WorkspaceHub DO          outbound mail driver
                    FTS5 index)                   (WebSockets: live        log | resend | cloudflare
                                                   updates + presence)
```

## Source layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Hono app, security headers, session + CSRF middleware, error pages, `fetch`/`email`/`scheduled` exports |
| `src/routes/auth.tsx` | Setup, login (incl. two-factor step), invites, logout |
| `src/routes/sso.tsx` | Google / Microsoft single sign-on: start, callback, workspace picker, invite acceptance, link/unlink |
| `src/routes/account.tsx` | Own profile, signature, availability, password, two-factor, sessions; password reset |
| `src/routes/tickets.tsx` | Ticket list (views, bulk), ticket page, replies, merge/split/links, snooze, CC, spam, fields, macros, `/live` |
| `src/routes/settings.tsx` | Admin settings: workspace, team, groups, SLA + business hours, macros, rules, fields, email, API keys, webhooks, outbox, blocked senders, audit, import/export |
| `src/routes/reports.tsx` | Reports dashboard and CSV export |
| `src/routes/kb.tsx` | Help-center editor (`/kb`) and public site (`/w/<slug>/kb`) |
| `src/routes/contacts.tsx` | Contacts directory, GDPR export/erase |
| `src/routes/notifications.tsx` | In-app notification inbox |
| `src/routes/public.tsx` | Web form and magic-link customer portal |
| `src/routes/csat.tsx` | Satisfaction survey pages |
| `src/routes/api.ts` | REST API v1 (API keys) |
| `src/routes/mcp.ts` | MCP endpoint `/api/mcp` (JSON-RPC over Streamable HTTP, stateless); tools in `src/lib/mcptools.ts`, auth and permissions in `src/lib/mcpauth.ts` |
| `src/channels/*` | Inbound channels: email, Chatwoot |
| `src/lib/sso.ts` | SSO mode (broker or direct) from env, signed flow cookie, relay / OAuth callback → provider identity |
| `src/lib/db.ts` | `Scoped` query helper — the tenant isolation boundary |
| `src/lib/tickets.ts` | Ticket domain: create, message, update, SLA, delete; fires notifications, webhooks, live events, CSAT, rules |
| `src/lib/rules.ts` | Rules engine (edge-triggered on update, loop-free) |
| `src/lib/search.ts` | List query, filters, search operators, FTS5, queue counts |
| `src/lib/*` | groups/round robin, hours (business hours), snooze, macros, relations (merge/split), csat, reports, fields, ccs, blocklist, notify, totp/mfa, transfer (import/export), markdown, i18n, mailer, webhooks, hub (DO), cron |
| `src/views/*` | Shared JSX views (layout, tickets, settings, public, onboarding, errors) |
| `migrations/` | D1 schema, forward-only (`0001`–`00NN`) |
| `public/static/` | `app.css`, `app.js` (no build step), htmx, favicon |

## Multi-tenancy

Every table has `workspace_id`. Tenant code never touches `env.DB` directly; it
uses `scoped(db, workspaceId)`, which binds the workspace id as `?1` and throws if
the SQL does not filter by `workspace_id = ?1`. The few unscoped lookups (session,
login, SSO identity lookup, invite/portal/API-key/reset/CSAT/2FA tokens by hash, workspace by slug or
inbound address, cron's workspace walk) are commented where they occur. Tests in
`test/` prove workspace A cannot read or write workspace B data across UI, API,
portal, attachments and every newer feature.

## Request flow

1. `loadSession` resolves the `fd_session` cookie (SHA-256 hash in D1) and the
   unread-notification count.
2. `csrf` checks a double-submit token and `Origin` on every unsafe request
   (except bearer-token routes `/api/*`, `/integrations/*`).
3. The route builds `Deps` (env, scoped DB, `waitUntil`, origin) and calls into
   `src/lib/tickets.ts`, the single place that changes tickets.
4. Side effects (mail, webhooks, live events, AI triage) run through
   `waitUntil` where possible so the response is not delayed.

## Domain events

Each ticket change writes `audit_log` rows, publishes a small event to the
workspace's `WorkspaceHub`, enqueues webhook deliveries, sends mail (requester,
CCs, assignee) and in-app notifications, and finally runs rules (`created`, or
`updated` when the ticket newly matches). Rule actions are applied in one update
with rules disabled, so they cannot cascade.

## Live updates and presence

One `WorkspaceHub` Durable Object per workspace accepts WebSockets with the
hibernation API. The Worker sets the agent's identity in headers when it proxies
`/live`; the DO stores it in each socket's serialized attachment along with the
ticket the agent is viewing and whether they are typing, and pushes per-ticket
presence lists. Keep-alive pings are answered by a WebSocket auto-response, so
idle tabs never wake the object. If the socket fails, the page polls.

## Email

- **In**: `email()` parses with `postal-mime`, resolves the workspace from the
  recipient, drops blocked senders and our own bounces, finds the ticket by
  `In-Reply-To`/`References`, plus-address or `[#n]` (the latter two only for the
  requester), follows merges, stores attachments in R2, keeps CCs.
- **Out**: every message gets a stable `Message-ID` so replies thread back. Mail
  is multipart text + escaped HTML; CCs get copies without the requester's portal
  link. Drivers implement one `send()`; every mail is also recorded in `outbox`.

## Security choices

See [decisions.md](decisions.md), [security-review.md](security-review.md) and `SECURITY.md`. Highlights: message HTML is never accepted,
only generated from escaped text; Markdown articles are escaped before markup is
added; attachments are always downloads with a sandbox CSP; passwords use
PBKDF2-SHA256 (100k); sessions, API keys, portal/reset/CSAT tokens and recovery
codes are stored hashed; optional TOTP two-factor for agents; optional Google / Microsoft sign-in
that never creates accounts and matches by email only when the provider verified it.
