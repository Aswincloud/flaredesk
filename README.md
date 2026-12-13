# flaredesk

An open-source helpdesk / ticketing system that runs **entirely on Cloudflare**:
one Worker, D1 for data, R2 for attachments, a Durable Object for live updates and
Email Workers for inbound mail. No servers, no containers, and it fits the free tier.

flaredesk is a **ticketing** tool, not a live-chat tool. It complements chat tools
such as [Chatwoot](https://www.chatwoot.com/): conversations that need follow-up can
be handed over to flaredesk, where they get a ticket number, an owner, an SLA and an
email thread.

[![CI](https://github.com/Aswincloud/flaredesk/actions/workflows/ci.yml/badge.svg)](https://github.com/Aswincloud/flaredesk/actions/workflows/ci.yml)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Aswincloud/flaredesk)

Website: <https://flaredesk.aswincloud.com>. The maintainers' own helpdesk runs
at <https://app.flaredesk.aswincloud.com>: this repository's `main`, deployed on
every push with the default configuration on its own domain
(`npm run deploy:domain`, below). The screenshots below are from a demo
workspace with sample data.

## Screenshots

| Ticket list | Ticket |
| --- | --- |
| ![Ticket list](docs/screenshots/after/tickets-desktop-light.png) | ![Ticket view](docs/screenshots/after/ticket-desktop-light.png) |
| ![Ticket list, dark](docs/screenshots/after/tickets-desktop-dark.png) | ![Ticket view, dark](docs/screenshots/after/ticket-desktop-dark.png) |

| Reports | Customer web form |
| --- | --- |
| ![Reports](docs/screenshots/after/reports-desktop-light.png) | ![Web form](docs/screenshots/after/web-form-desktop-light.png) |

Light and dark follow the system setting, and every page works from a 375px
phone up to a wide desktop. More shots (settings, board, overview, phone) are in
[`docs/screenshots/after`](docs/screenshots/after); the pre-redesign UI is kept
in [`docs/screenshots/before`](docs/screenshots/before) for comparison. They are
taken with `node scripts/screenshots.mjs <base-url> <out-dir> <credentials-file>`.
The UI uses [Inter](https://rsms.me/inter/) (SIL OFL) and
[Lucide](https://lucide.dev) icons (ISC), both bundled under `public/static` and
`src/views/icons-data.ts`: nothing is loaded from another origin.

## Features

- **Setup in one screen** – the first visit to a fresh install creates the workspace
  and the owner account.
- **Agents and roles** – `owner`, `admin`, `agent`; email + password login, invite
  teammates by link, login rate limiting, CSRF protection on every form.
- **Single sign-on** – optional "Continue with Google / Microsoft", through an
  OAuth broker or your own OAuth apps; access stays invite-only (see below).
  Customers can open their portal the same way.
- **Ticket list** – filter by status, assignee ("mine", "unassigned"), priority and
  tag; search subject, message bodies, requester name/email or `#number`; sort;
  pagination; SLA badges (due / overdue).
- **Ticket view** – thread of public replies and internal notes, reply/note composer,
  inline status / priority / assignee / tags, attachments (R2), requester panel with
  their other tickets, activity log.
- **Channels in**
  - **Email** – new mail opens a ticket; replies thread back by `In-Reply-To`,
    plus-address (`support+123@…`) or `[#123]` in the subject; attachments go to R2.
  - **Web form** – public `/w/<slug>/new` with honeypot and rate limit.
  - **Help button** – one `<script src="…/w/<slug>/widget.js">` tag adds a floating
    button to your site that opens the web form (snippet in Settings → Email & channels).
  - **Chat notifications** – new tickets, SLA breaches and bad ratings posted to a
    Slack, Mattermost or Rocket.Chat incoming webhook.
- **Agent workflow** – kanban board, Ctrl/⌘K command palette, unread markers,
  folded quoted email history, desktop notifications, time tracking, macros
  that tag and assign, optional assign-on-reply, opt-in daily summary email.
- **SLA pause** – pending and on-hold tickets stop the resolution clock;
  out-of-hours auto-reply says when the team is back.
  - **REST API** – `/api/v1` with workspace API keys ([docs/api.md](docs/api.md)).
  - **MCP** – `/api/mcp` lets Claude Code and AI agents work tickets as a team
    member, with personal read-only or read-write keys ([docs/mcp.md](docs/mcp.md)).
  - **Chatwoot** – `POST /integrations/chatwoot/<token>` turns a Chatwoot
    conversation into a ticket and keeps it in sync ([docs/chatwoot.md](docs/chatwoot.md)).
- **Email out** – public replies are emailed to the requester with `[#123]` in the
  subject and proper threading headers; assignees are notified on assignment and on
  new requester replies.
- **Customer portal** – requesters get a magic link (no account) to see their
  tickets (public messages only) and reply.
- **SLA** – first-response and resolution targets per priority; a cron job marks
  breaches and notifies the assignee (or admins when unassigned).
- **Automations** – auto-acknowledgement email, auto-close of solved tickets after N
  days, optional AI triage with Workers AI (suggested priority, tags and a one-line
  summary as an internal note).
- **Live updates** – new tickets and messages appear without reloading (Durable
  Object WebSockets with hibernation, polling fallback).
- **Outgoing webhooks** – `ticket.created`, `ticket.updated`, `message.created`,
  HMAC-SHA256 signed, retried with backoff, delivery log.
- **Settings** – workspace, team and invites, SLA policies, API keys, webhooks,
  email & channels, outbox viewer.

### Beyond v0.1

- **Productivity** – saved views (personal or shared with the team), queue counts,
  bulk actions, canned responses with placeholders such as
  `{{requester.first_name}}`, signatures, drafts that survive reloads, Send & solve,
  snooze, keyboard shortcuts (`?` lists them), installable on phones.
- **Collaboration** – an Overview start page, see who else is viewing or replying
  on a ticket, @mentions in notes, follow tickets, in-app notifications with
  per-agent email preferences, away status.
- **Email smarts** – threading by headers, plus-address or `[#123]`, CC kept,
  teammates' forwards opened for the original sender, auto-replies never looped.
- **Ticket hygiene** – merge duplicates (messages and email threading move to the
  survivor), split a message into its own ticket, link related tickets, CC,
  custom fields, spam handling with a blocklist.
- **Teams** – groups with round-robin assignment, a default group, and extra
  support addresses routed to groups (billing@ → Billing). Collaborators (e.g.
  engineers) can read tickets and add internal notes without being able to reply.
- **Rules** – "when a ticket is created/updated/overdue/quiet for N hours and conditions match, then set
  priority/status, assign, move to group, add/remove tags, add a note or reply to
  the requester"; loop-free by design, editable and reorderable.
- **SLA** – business hours per time zone, warnings 30 minutes before a target,
  faster targets for VIP organizations.
- **Customer satisfaction** – one-click good/bad survey after a ticket is solved;
  requesters can also mark their request resolved in the portal.
- **Reports** – volume per day, arrival heatmap, median first-response and
  resolution times, SLA compliance, CSAT, per agent / tag / channel, CSV export.
- **Organizations & contacts** – customers grouped by company email domain, contact
  notes, duplicate-contact merge; duplicate-ticket hints with one-click merge.
- **Side conversations** – email a vendor or another team from a ticket; their
  answer comes back as an internal note.
- **Backups** – a JSON backup of every workspace to R2 every day (last 7 kept).
- **AI (optional)** – with a Workers AI binding: triage notes on new tickets and a
  *Suggest reply* button that drafts an answer from the thread and help-center articles.
- **Help center** – Markdown knowledge base with a public site per workspace;
  articles are suggested on the web form while the customer types.
- **Search** – full-text search (SQLite FTS5) over every message, with operators:
  `status:open`, `priority:high`, `tag:billing`, `from:acme.com`, `is:unassigned`, `is:mine`.
- **Contacts & privacy** – contacts directory, per-person data export and GDPR
  erase; whole-workspace JSON export and import.
- **Accounts** – two-factor authentication (TOTP apps + one-time recovery codes),
  password reset by email, change password, sign out other devices, away status,
  audit log viewer, getting-started checklist with sample data.
- **Languages** – the web form, portal, help center, surveys and customer emails come
  in English, German, French and Spanish (the visitor's browser language when
  available, else the workspace's); strings live in `src/lib/i18n.ts`.

## Quick start (local development)

Requirements: Node.js 20+ and npm. No Cloudflare account is needed for local dev;
Wrangler simulates D1, R2 and Durable Objects on your machine.

```sh
git clone https://github.com/Aswincloud/flaredesk.git
cd flaredesk
npm install
npx wrangler d1 migrations apply DB --local   # or: npm run db:migrate:local
npm run dev                                    # wrangler dev, http://localhost:8787
```

Open http://localhost:8787 and create your workspace. Outgoing mail uses the `log`
driver, so every email lands in **Settings → Outbox** instead of being sent.

## Deploy

### One click

Use the **Deploy to Cloudflare** button above. Cloudflare forks the repository into
your GitHub account, provisions the D1 database, R2 bucket and Durable Object, and
deploys the Worker. Then apply the migrations (see step 4 below) and open the
`*.workers.dev` URL to run the first-time setup.

### Two commands

`wrangler.jsonc` is a ready-made configuration without any account-specific ids:

```sh
npm install && npx wrangler login
npm run deploy           # deploys, lets Wrangler create flaredesk-db / flaredesk-files, applies migrations
```

Then set `PUBLIC_URL` (and `EMAIL_FROM`) in `wrangler.jsonc` to your
`*.workers.dev` URL and run it again. If your Wrangler version does not create
missing D1/R2 resources automatically, create them first as shown below.

### On your own domain

The default config serves flaredesk on `*.workers.dev`. To use a domain whose
zone is in your Cloudflare account instead:

```sh
DOMAIN=help.example.com npm run deploy:domain
```

`scripts/custom-domain-config.mjs` writes `wrangler.custom.jsonc` (not
committed): your `wrangler.jsonc` plus the custom domain, with the workers.dev
and preview URLs turned off and `PUBLIC_URL` set to `https://help.example.com`.
Cloudflare creates the DNS record and the certificate. The Worker, database and
bucket stay the same, so you can switch an existing install. If you deploy with
Workers Builds, use `DOMAIN=help.example.com npm run deploy:domain` as the
deploy command.
`EMAIL_DRIVER`, `EMAIL_FROM` and `INBOUND_DOMAIN` can be set the same way, e.g.
`DOMAIN=help.example.com EMAIL_DRIVER=resend EMAIL_FROM=support@example.com npm run deploy:domain`
(the Resend key is a secret: `npx wrangler secret put RESEND_API_KEY`).

### Manually with Wrangler

```sh
npm install
npx wrangler login                             # or set CLOUDFLARE_API_TOKEN

# 1. Create the database and the bucket
npx wrangler d1 create flaredesk-db            # prints a database_id
npx wrangler r2 bucket create flaredesk-files
```

2. Edit `wrangler.jsonc`:
   - `name` – your Worker name (e.g. `flaredesk`)
   - `d1_databases[0].database_name` / `database_id` – from `wrangler d1 create`
   - `r2_buckets[0].bucket_name` – the bucket you created
   - `vars` – see the configuration reference below (at least `EMAIL_FROM`,
     `INBOUND_DOMAIN` and, for emails sent outside a request, `PUBLIC_URL`)

```sh
# 3. Secrets (only if you use the resend driver)
npx wrangler secret put RESEND_API_KEY

# 4. Create the tables
npx wrangler d1 migrations apply DB --remote

# 5. Deploy
npx wrangler deploy
```

The detailed guide – email routing, outbound drivers, AI, single sign-on, upgrades
and backups – is in [docs/self-hosting.md](docs/self-hosting.md).

## Single sign-on (Google and Microsoft)

Optional. When configured, the login page shows **Continue with Google** /
**Continue with Microsoft**, invites can be accepted with either, and agents can
link or unlink accounts under **Account**. Nothing changes when it is not
configured. SSO needs `PUBLIC_URL`: the callback URL is built from it, never from
the request's Host header.

Access stays admin-controlled: SSO **never creates an agent on its own**. A
Google/Microsoft account signs in as the agent it is linked to; an account that
is not linked yet is matched to an existing agent only by an email address the
provider has *verified*, and is linked on that first sign-in. Someone without an
account gets "ask an admin for an invite". Two-factor still applies, removed
agents are refused, and every sign-in, link, unlink and denied attempt is in the
audit log. The full policy is decision 41 in [docs/decisions.md](docs/decisions.md).

The **customer portal** (`/w/<slug>/portal`) shows the same buttons next to the
"Email me a link" form. A customer who signs in there gets exactly what the
emailed magic link gives: their own requests in that workspace (and a way to
open new ones), nothing else. It needs an email the provider has verified,
refuses blocked senders, creates the contact for a new address, and never
creates a session or agent account: an agent's address used there only gets the
customer view. Same callback URL, so nothing extra to register (decision 42).

Two modes, chosen by which settings are present (broker wins if both are):

- **Broker mode** – a central OAuth broker holds the Google/Microsoft apps and
  hands back a short-lived signed relay. Set `AUTH_BROKER_URL` and `RELAY_SECRET`
  (and `AUTH_BROKER_SITE` if your site id isn't `flaredesk`). The broker must send
  the user back to `https://<host>/auth/sso/<provider>/callback`. Both providers
  are shown.
- **Direct mode** – for self-hosters with their own OAuth apps. Set
  `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` and/or `MICROSOFT_CLIENT_ID` +
  `MICROSOFT_CLIENT_SECRET` (+ optional `MICROSOFT_TENANT_ID`); only providers
  with credentials are shown. Register the redirect URI
  `https://<host>/auth/sso/<provider>/callback`. **Microsoft only reports a
  verified email if the Entra app adds the optional ID-token claims `email` and
  `xms_edov`**; without them Microsoft accounts can't be matched by email (they
  can still be linked from the account page). Step by step:
  [docs/self-hosting.md](docs/self-hosting.md#10-optional-single-sign-on-google--microsoft).

## Configuration reference

Variables live in `wrangler.jsonc` under `vars`; secrets are set with
`wrangler secret put` and never committed.

| Name | Kind | Default | Purpose |
| --- | --- | --- | --- |
| `EMAIL_DRIVER` | var | `log` | Outbound mail driver: `log` (store in the Outbox only), `resend`, or `cloudflare` (`send_email` binding). Unknown values fall back to `log`. |
| `EMAIL_FROM` | var | – | Default From address. A workspace can override it in Settings → Email & channels. If neither is set, the workspace inbound address is used. |
| `INBOUND_DOMAIN` | var | `example.com` | Domain routed to the Worker by Email Routing. Workspaces without a custom inbound address receive mail at `<slug>@INBOUND_DOMAIN`; also used for reply plus-addresses and outbound `Message-ID`s. |
| `AUTO_CLOSE_DAYS` | var | `4` | Present in `wrangler.jsonc`, but the effective value is the per-workspace setting (Settings → General, default 4, `0` disables). |
| `PUBLIC_URL` | var | – | Public base URL, e.g. `https://flaredesk.example.workers.dev`. Used for every link in outgoing email (reset, portal and ticket links). Without it, mail sent during a web request falls back to that request's origin — set it when self-hosting behind a proxy, where the Host header is client-controlled — and mail sent outside a request (inbound auto-replies, cron notices) points to `https://flaredesk.invalid`. |
| `TRUSTED_AUTHSERV_ID` | var | `mx.cloudflare.net` | authserv-id of the `Authentication-Results` header your mail server adds; only then are teammates' forwarded emails opened for the original sender. |
| `RESEND_API_KEY` | secret | – | API key for the `resend` driver. |
| `AUTH_BROKER_URL` | secret or var | – | SSO broker mode: base URL of the OAuth broker (https). Active together with `RELAY_SECRET`; takes precedence over direct mode. |
| `RELAY_SECRET` | secret | – | SSO broker mode: this site's shared secret with the broker; verifies relay tokens. |
| `AUTH_BROKER_SITE` | var | `flaredesk` | SSO broker mode: this site's id at the broker. |
| `GOOGLE_CLIENT_ID` | var | – | SSO direct mode: Google OAuth client id. |
| `GOOGLE_CLIENT_SECRET` | secret | – | SSO direct mode: Google OAuth client secret. |
| `MICROSOFT_CLIENT_ID` | var | – | SSO direct mode: Microsoft Entra application (client) id. |
| `MICROSOFT_CLIENT_SECRET` | secret | – | SSO direct mode: Microsoft Entra client secret. |
| `MICROSOFT_TENANT_ID` | var | `common` | SSO direct mode: `common`, `organizations`, `consumers` or your tenant id/domain to allow only your organization. |
| `SSO_STATE_SECRET` | secret | derived | Optional key (32+ characters) for SSO's signed cookies. When unset it is derived from `RELAY_SECRET` (broker) or the client secrets (direct); set it if you want to rotate those independently. |
| `DB` | D1 binding | required | Main database. |
| `FILES` | R2 binding | required | Attachments. If missing, attachments are dropped with a warning. |
| `HUB` | Durable Object binding | required | `WorkspaceHub` class for live updates. |
| `AI` | Workers AI binding | optional | Enables AI triage (`"ai": { "binding": "AI" }`). Skipped cleanly when absent. |
| `EMAIL` | `send_email` binding | optional | Required by the `cloudflare` driver (`"send_email": [{ "name": "EMAIL" }]`). |
| Cron | trigger | `*/5 * * * *` | SLA breaches, auto-close, webhook retries, housekeeping. |

## First-run setup

1. Open the Worker URL. A fresh install redirects to `/setup`.
2. Enter the workspace name, slug (used in `/w/<slug>/new` and `<slug>@INBOUND_DOMAIN`),
   your name, email and a password (10+ characters).
3. You land on **Settings → Getting started**, a checklist that tracks invites,
   email setup and your first ticket. **Add sample tickets** fills the inbox with
   five realistic, `sample`-tagged tickets (never emailed); **Remove sample data**
   deletes them again without touching real tickets.
4. In **Settings**:
   - **Team** – create invite links for agents and admins (valid 7 days).
   - **SLA** – adjust targets per priority (defaults: urgent 1h/4h, high 4h/24h,
     normal 8h/3d, low 24h/7d; `0` disables a target).
   - **Email & channels** – set the From and inbound address, generate the Chatwoot
     integration URL.
   - **API keys / Webhooks** – for integrations.
5. Share the public web form `https://<host>/w/<slug>/new` and the portal sign-in
   page `https://<host>/w/<slug>/portal`.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `j` / `k` | Move down / up in the ticket list |
| `o` or `Enter` | Open the selected ticket |
| `x` | Select the ticket for bulk actions |
| `r` | Focus the composer in reply mode |
| `n` | Focus the composer in internal-note mode |
| `a` / `s` | Assign the open ticket to me / mark it solved |
| `/` | Focus search |
| `c` | Create a ticket |
| `g` then `t` | Go to the ticket list |
| `?` | Show all shortcuts |
| `Esc` | Leave the current text field |

## Limits worth knowing

- **D1 queries per request**: Cloudflare allows 50 on the Workers Free plan and
  1000 on paid plans. Everyday actions stay far below that; bulk actions (up to
  50 tickets) and imports (up to 200 tickets per file) can need a paid plan when
  used at full size on large selections.
- **Attachments**: 10 files per message, 10 MB each (R2 free tier: 10 GB).
- **Search** uses SQLite FTS5 inside D1; `wrangler d1 export` can't export the
  index, so use Time Travel, the daily R2 JSON backups or Settings → Import &
  export for copies.
- **Email**: inbound needs Cloudflare Email Routing on your domain; outbound
  needs the Resend or Cloudflare Email Sending driver (the default `log` driver
  only records mail in the Outbox).

## Testing

```sh
npm test            # vitest + @cloudflare/vitest-pool-workers (real D1/R2/DO, in-process)
npm run typecheck   # tsc --noEmit, strict
```

## Documentation

- [docs/user-guide.md](docs/user-guide.md) – for agents and admins: every feature in one place
- [docs/api.md](docs/api.md) – REST API v1 and webhooks
- [docs/mcp.md](docs/mcp.md) – MCP server for Claude Code and AI agents
- [docs/openapi.json](docs/openapi.json) – OpenAPI 3.1 description of the API (import into Postman, Insomnia or a client generator)
- [docs/chatwoot.md](docs/chatwoot.md) – Chatwoot hand-off
- [docs/self-hosting.md](docs/self-hosting.md) – deployment, email routing, upgrades, backups
- [docs/architecture.md](docs/architecture.md) – how it is built
- [docs/spec.md](docs/spec.md) – the product spec it was built from, and [docs/decisions.md](docs/decisions.md) – design decisions and why
- [docs/security-review.md](docs/security-review.md) – findings of the security review and how each was fixed
- [docs/ui-design-brief.md](docs/ui-design-brief.md) – the design brief behind the current UI
- [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md)

## License

[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). If you run a
modified flaredesk as a network service, you must offer its source to its users.
