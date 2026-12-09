# flaredesk — product spec (v0.1)

An open-source helpdesk / ticketing system that runs **entirely on Cloudflare**:
one Worker, D1 for data, R2 for attachments, a Durable Object for live updates,
Email Workers for inbound mail. Self-host with a "Deploy to Cloudflare" button
on the free tier; a hosted cloud version may come later, so the data model is
multi-workspace from day one.

It is a **ticketing** system, not a live-chat tool. It complements chat tools
such as Chatwoot (which can hand conversations to it) rather than replacing them.

License: **AGPL-3.0**.

## Users

- **Agents** (staff) work tickets in the web app. Roles: `owner`, `admin`, `agent`.
- **Requesters** (customers) open tickets by email, web form or API, and follow
  them on a customer portal via a magic link — no account needed.

## Stack (fixed — do not change)

- TypeScript, **Hono** on Cloudflare Workers, Wrangler 4, `compatibility_date` recent.
- Server-rendered UI with Hono JSX + **htmx** (no SPA build step). Small hand-written
  CSS (no Tailwind build); must look clean and work on a phone.
- **D1** with SQL migrations in `migrations/`. **R2** for attachments.
- One **Durable Object** class (`WorkspaceHub`) per workspace for live updates over
  WebSockets (hibernation API); the UI falls back to htmx polling if it fails.
- Inbound email via the Worker `email()` handler, parsed with `postal-mime`.
- Outbound email behind an interface with drivers: `log` (default, dev/demo —
  stores the message in an `outbox` table viewable by admins), `resend`,
  `cloudflare` (the `send_email` binding). Demo uses `log`.
- Tests: **vitest** with `@cloudflare/vitest-pool-workers` (real D1/R2/DO in tests).
- No other frameworks or services unless strictly needed and small.

## Data model (every table has `workspace_id`; every query filters by it)

workspaces, users (agents, PBKDF2 password hash via WebCrypto), memberships (role),
sessions, contacts (requesters: name, email, phone), tickets (number per workspace,
subject, status `new|open|pending|on_hold|solved|closed`, priority `low|normal|high|urgent`,
assignee_id, contact_id, channel `email|web|api|chatwoot`, tags, first_response_due_at,
resolution_due_at, first_responded_at, solved_at, created/updated), messages (ticket_id,
author type agent|contact|system, `public` vs internal note, body text + sanitised html,
email message-id for threading), attachments (R2 key, filename, type, size), tags,
api_keys (hashed, prefix shown), webhooks (url, secret, events), audit_log, outbox,
portal_tokens (magic links, hashed, expiring), sla_policies (per priority: first response
+ resolution minutes).

## Features — v0.1 (all required for "done")

1. **Setup**: first visit to a fresh install shows "create workspace + owner account".
2. **Auth**: email + password login, secure session cookie (HttpOnly, Secure, SameSite=Lax),
   logout, CSRF protection on every POST, login rate limiting, invite agents by link.
3. **Ticket list**: filters (status, assignee, priority, tag, "mine", "unassigned"),
   search (subject, body, contact email), sort, pagination, SLA badge (due/overdue).
4. **Ticket view**: thread of public replies and internal notes, reply / note composer,
   change status/priority/assignee/tags inline, attachments upload/download,
   requester panel with their other tickets, activity (audit) entries.
5. **Channels in**:
   - Email: `email()` handler — new mail creates a ticket; a reply (In-Reply-To /
     `[#123]` in subject / plus-address) appends to the ticket; attachments to R2.
   - Web form: public `/w/<workspace-slug>/new` form (with honeypot + rate limit).
   - REST API: `/api/v1` with API keys — create ticket, add message, get/list tickets,
     update status. JSON, documented in `docs/api.md`.
   - Chatwoot integration: `POST /integrations/chatwoot/<token>` accepts a Chatwoot
     webhook payload (or a simple JSON) and creates/updates a ticket, storing the
     conversation link. Documented.
6. **Channels out**: agent public replies email the requester (via the outbound driver),
   with ticket number in the subject and proper threading headers; notify the assignee
   on assignment and on new requester replies.
7. **Customer portal**: requester gets a magic link (in the auto-reply email / shown after
   web form) to view their tickets' status and thread (public messages only) and reply.
8. **SLA**: per-priority targets; due times computed on create/priority change; overdue
   shown in list; a Cron Trigger marks breaches and notifies.
9. **Automations (simple)**: auto-acknowledge email to requester; auto-close `solved`
   tickets after N days (cron); optional AI triage via Workers AI binding — suggest
   priority + tags + one-line summary as an internal note (skip cleanly if no binding).
10. **Live updates**: new tickets / messages appear without reload for agents viewing
    the list or the ticket (Durable Object WebSocket; polling fallback).
11. **Webhooks out**: `ticket.created`, `ticket.updated`, `message.created`, HMAC-SHA256
    signed, retried via Queue or `ctx.waitUntil` with backoff; delivery log.
12. **Settings**: workspace name/slug, agents & invites, SLA policies, API keys, webhooks,
    email settings (driver, from address, inbound address shown), outbox viewer (log driver).
13. **Self-host**: `README.md` with a Deploy to Cloudflare button, manual setup
    (`wrangler d1 create`, migrations, `wrangler deploy`), email routing setup guide,
    configuration reference. `LICENSE` (AGPL-3.0), `CONTRIBUTING.md`, `SECURITY.md`.

## Quality bar

- Tenant isolation: tests proving workspace A can never read/write workspace B data
  (UI routes, API, portal, attachments).
- Security: all user content escaped/sanitised; attachments served with
  `Content-Disposition: attachment` and safe content types; secrets only via
  `wrangler secret`; no secrets in the repo; passwords PBKDF2 ≥ 100k iterations.
- `npm test` passes; `npm run typecheck` passes; `npm run lint` if configured.
- Works on a phone-width screen.
- Every feature above has at least one test; the main flows have integration tests.

## Demo deployment

- Worker name `flaredesk-demo`, D1 `flaredesk-demo-db`, R2 `flaredesk-demo-files`,
  on **workers.dev only** (no routes, no custom domains).
- Seeded with fake data (fake names, example.com emails) — never real customer data.
- Outbound email driver `log`. No inbound email routing is configured.
- Owner login for the demo is stored only outside the repository (never committed).

## After v0.1 — keep improving until the deadline (in this order)

Polish (do these first, each with tests where it makes sense):
1. UI quality pass: consistent spacing/typography, empty states, loading and error
   states, flash messages, keyboard shortcuts (j/k, r reply, n note), dark mode
   (prefers-color-scheme), favicon, good mobile layout. Accessible (labels, focus,
   contrast).
2. Reliability: input validation everywhere with clear errors, pagination limits,
   D1 indexes for list/search queries, graceful behaviour when R2/AI/DO are missing.
3. Docs: screenshots-free but thorough README, architecture doc, API reference with
   curl examples, self-host guide incl. email routing, upgrade/migration notes.
4. Onboarding: setup wizard steps (workspace, first agent, email address, SLA
   defaults), sample data toggle, in-app help text.
5. Hardening: security headers (CSP, frame-ancestors, referrer), session rotation,
   password reset by email, audit log viewer, account lockout.

Features (after polish):
6. Saved views / filters per agent, bulk actions (assign, close, tag).
7. Canned responses (macros) with placeholders.
8. Ticket merge and split; link related tickets.
9. Customer satisfaction (CSAT) rating link after solve, with a report.
10. Reports dashboard: volume, first-response and resolution times, SLA compliance,
    per agent / per tag, CSV export.
11. Full-text search using D1 FTS5.
12. Teams / groups with round-robin auto-assignment.
13. Rules engine: "when ticket created/updated and conditions → actions".
14. Knowledge base (public articles) linked from the portal and web form.
15. Data export/import (JSON) for a workspace; GDPR delete of a contact.
16. i18n scaffolding (English first, strings in one place).

Never trade correctness, security or tests for features. A smaller, solid product
beats a bigger shaky one.
