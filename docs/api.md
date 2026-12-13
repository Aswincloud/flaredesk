# REST API v1

A machine-readable OpenAPI 3.1 description lives in [openapi.json](openapi.json).

Base URL: `https://<your-host>/api/v1`. All requests and responses are JSON.
Implementation: `src/routes/api.ts`.

## Authentication

Create a key in **Settings → API keys** (admins only). The full key is shown once;
only its SHA-256 hash and an 8-character prefix are stored. Keys look like:

```
fdk_<8-char prefix>_<secret>
```

Send it as a Bearer token:

```sh
export FD=https://flaredesk.example.com/api/v1
export FD_KEY=fdk_AbCd1234_...

curl -H "Authorization: Bearer $FD_KEY" "$FD/tickets"
```

A key belongs to one workspace and has a scope, chosen when you create it:

- `read_write` can see and change everything in the workspace.
- `read` can only send `GET` and `HEAD` requests; `POST` and `PATCH` get `403 forbidden`.

Keys created before scopes existed keep `read_write`. New keys default to `read` in
the Settings form, so pick `read and write` for integrations that create tickets or
reply. Personal MCP keys (Account → MCP access, see [mcp.md](mcp.md)) are not
accepted here, and workspace keys are not accepted by `/api/mcp`.

Revoking a
key (Settings → API keys) takes effect immediately. Requests made with a key appear in
the ticket activity as `API: <key name>`.

## Rate limit

600 requests per minute per key (fixed one-minute window). Over the limit you get
`429` with code `rate_limited`. There is no `Retry-After` header; wait for the next
minute.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "validation_failed", "message": "subject is required; requester.email must be a valid email" } }
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not a JSON object |
| 401 | `unauthorized` | Missing, malformed, revoked or unknown key |
| 403 | `forbidden` | Read-only key used for POST/PATCH |
| 404 | `not_found` | Unknown ticket number or endpoint |
| 422 | `validation_failed` | Field validation; all problems joined with `; ` |
| 429 | `rate_limited` | More than 600 requests/minute for this key |
| 500 | `internal_error` | Unexpected server error |

## Objects

Timestamps are ISO 8601 strings in UTC (or `null`). Tickets are addressed by their
per-workspace `number`, not by `id`.

### Ticket

```json
{
  "id": "6f1c0e1e-6c4e-4c43-9a43-1f7a3f0b2b51",
  "number": 42,
  "subject": "Cannot reset my password",
  "status": "open",
  "priority": "normal",
  "channel": "api",
  "assignee_id": null,
  "group_id": null,
  "contact_id": "0b8f5c1a-...",
  "tags": ["billing", "login"],
  "fields": { "order_number": "A-1042" },
  "external_url": null,
  "first_response_due_at": "2026-01-05T17:00:00.000Z",
  "resolution_due_at": "2026-01-08T09:00:00.000Z",
  "first_responded_at": null,
  "solved_at": null,
  "created_at": "2026-01-05T09:00:00.000Z",
  "updated_at": "2026-01-05T09:00:00.000Z",
  "requester": { "id": "0b8f5c1a-...", "name": "Jane Doe", "email": "jane@example.com" }
}
```

- `status`: `new | open | pending | on_hold | solved | closed`
- `priority`: `low | normal | high | urgent`
- `channel`: `email | web | api | chatwoot`
- `fields`: custom field values keyed by the field's API key (Settings → Ticket fields). `POST /tickets` and `PATCH /tickets/{number}` accept the same object; values are validated against the field type, `null` or `""` clears a value, unknown keys are a `422`.
- `group_id`: the ticket's group (Settings → Groups); new tickets get the workspace default group, and round-robin groups assign them
- `external_url`: link back to the source (e.g. the Chatwoot conversation)
- `requester` is included by create, get and update, not in list items.
- Get-one additionally includes `messages`.

### Message

```json
{
  "id": "c1d2...",
  "author_type": "agent",
  "author_name": "API: Zapier",
  "public": true,
  "body": "Thanks, we're looking into it.",
  "created_at": "2026-01-05T09:05:00.000Z"
}
```

`author_type` is `agent`, `contact` (the requester) or `system` (e.g. AI triage).
`public: false` is an internal note that the requester never sees.

### Tags

Tags are normalised: lowercased, only `a-z 0-9 space _ -`, spaces become `-`,
max 30 characters, at most 20 per ticket. Non-string entries are dropped.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/tickets` | List / search tickets |
| `POST` | `/tickets` | Create a ticket |
| `GET` | `/tickets/{number}` | Get a ticket with its messages |
| `POST` | `/tickets/{number}/messages` | Add a reply, note or requester message |
| `PATCH` | `/tickets/{number}` | Update status, priority, assignee, tags, subject |
| `GET` | `/attachments/{id}` | Download an attachment |
| `GET` | `/members` | Agents: `{ id, name, email, role, away }` (for `assignee_id`) |
| `GET` | `/groups` | Groups: `{ id, name, auto_assign, member_ids }` (for `group_id`) |
| `GET` | `/contacts` | List / search requesters |
| `GET` | `/contacts/{id}` | Get a requester with their tickets |
| `GET` | `/articles` | List help-center articles |
| `GET` | `/articles/{id-or-slug}` | Get one article (Markdown) |

### List tickets

```
GET /tickets
```

Query parameters (all optional):

| Param | Values | Default |
| --- | --- | --- |
| `status` | a status, `active` (new, open, pending, on_hold) or `all` | `active` |
| `assignee` | a user id, or `none` for unassigned. (`me` has no meaning for API keys and is ignored.) | any |
| `priority` | `low`, `normal`, `high`, `urgent` | any |
| `tag` | a tag name | any |
| `q` | search in subject, message bodies, requester email and name; `42` or `#42` also matches the ticket number | – |
| `sort` | `updated`, `created`, `number`, `priority`, `due` (earliest SLA target) | `updated` |
| `dir` | `asc`, `desc` | `desc` |
| `page` | 1 – 1000 | `1` |
| `per_page` | 1 – 100 | `25` |

Invalid values fall back to the default instead of failing.

```sh
curl -H "Authorization: Bearer $FD_KEY" \
  "$FD/tickets?status=all&priority=urgent&q=invoice&sort=created&per_page=50"
```

```json
{ "data": [ { "number": 42, "subject": "...", "tags": [] } ], "page": 1, "per_page": 50, "has_more": false }
```

Paginate by incrementing `page` while `has_more` is `true`.

### Create a ticket

```
POST /tickets
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `subject` | string | yes | max 250 characters |
| `body` | string | yes | first message, max 100 000 characters; stored as a public message from the requester |
| `requester.email` | string | yes | contact is created or reused by email |
| `requester.name` | string | no | only fills a blank name on an existing contact |
| `requester.phone` | string | no | same |
| `priority` | string | no | default `normal`; SLA due times are computed from it |
| `tags` | string[] | no | |
| `assignee_id` | string | no | must be a member of the workspace; the assignee is emailed |
| `notify_requester` | boolean | no | `true` sends the auto-acknowledgement (with a portal link) if the workspace has auto-acknowledge enabled. Default `false`. |

```sh
curl -X POST "$FD/tickets" \
  -H "Authorization: Bearer $FD_KEY" -H "Content-Type: application/json" \
  -d '{
    "subject": "Order 1001 arrived damaged",
    "body": "The box was crushed and the mug is broken.",
    "requester": { "email": "jane@example.com", "name": "Jane Doe" },
    "priority": "high",
    "tags": ["shipping"],
    "notify_requester": true
  }'
```

Returns `201` with `{ "data": <ticket> }`. The ticket starts in status `new` with
channel `api`. Fires the `ticket.created` webhook and, if enabled, AI triage.

### Get a ticket

```
GET /tickets/{number}
```

```sh
curl -H "Authorization: Bearer $FD_KEY" "$FD/tickets/42"
```

Returns `{ "data": <ticket + "messages": [<message>, ...]> }`, oldest message first.
**Internal notes are included** (`public: false`); filter them out before showing the
thread to a customer.

### Add a message

```
POST /tickets/{number}/messages
```

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `body` | string | required | max 100 000 characters |
| `author` | `"agent"` or `"requester"` | `"agent"` | |
| `public` | boolean | `true` | `false` makes an internal note. Ignored for `requester` (always public). |

Behaviour depends on the author:

- **agent, public** – a reply. It is emailed to the requester (subject `[#42] …`,
  threading headers, portal link), sets `first_responded_at` if unset, and moves a
  `new` ticket to `open`.
- **agent, `public: false`** – an internal note; nothing is emailed.
- **requester** – recorded as the ticket's contact. A ticket in `pending`, `on_hold`,
  `solved` or `closed` is reopened to `open`, and the assignee is notified.

```sh
# Public reply (emails the requester)
curl -X POST "$FD/tickets/42/messages" \
  -H "Authorization: Bearer $FD_KEY" -H "Content-Type: application/json" \
  -d '{ "body": "A replacement is on its way." }'

# Internal note
curl -X POST "$FD/tickets/42/messages" \
  -H "Authorization: Bearer $FD_KEY" -H "Content-Type: application/json" \
  -d '{ "body": "Courier claim filed.", "public": false }'

# Message on behalf of the requester (e.g. imported from another system)
curl -X POST "$FD/tickets/42/messages" \
  -H "Authorization: Bearer $FD_KEY" -H "Content-Type: application/json" \
  -d '{ "body": "Thanks! Any tracking number?", "author": "requester" }'
```

Returns `201` with `{ "data": <message> }`. Fires `message.created`. Attachments are
not supported through the API in v0.1.

### Update a ticket

```
PATCH /tickets/{number}
```

Send only the fields you want to change:

| Field | Type | Notes |
| --- | --- | --- |
| `status` | string | `solved` sets `solved_at`; reopening clears it |
| `priority` | string | SLA due times are recomputed **from the ticket's creation time**, so raising priority can make a ticket overdue immediately |
| `assignee_id` | string or `null` | `null` or `""` unassigns; a new assignee is emailed |
| `group_id` | string or `null` | move to a group (`GET /groups`); an unassigned ticket entering an auto-assign group gets an assignee |
| `tags` | string[] | replaces the whole tag set |
| `subject` | string | non-empty |

```sh
curl -X PATCH "$FD/tickets/42" \
  -H "Authorization: Bearer $FD_KEY" -H "Content-Type: application/json" \
  -d '{ "status": "solved", "tags": ["shipping", "refund"] }'
```

Returns `200` with `{ "data": <ticket> }`. If anything changed, fires
`ticket.updated` (with the list of changed fields) and writes activity entries.


### Attachments

`POST /tickets` and `POST /tickets/{number}/messages` accept an `attachments`
array (max 10 files, 10 MB each after decoding):

```json
"attachments": [
  { "filename": "invoice.pdf", "content_type": "application/pdf", "content_base64": "JVBERi0xLjcK..." }
]
```

Messages returned by `GET /tickets/{number}` and `POST /tickets/{number}/messages`
list their files as `"attachments": [{ "id", "filename", "content_type", "size" }]`.
Download one with:

```
GET /attachments/{id}
```

The response is always a download (`Content-Disposition: attachment`); content
types outside a small safe list are served as `application/octet-stream`.

```sh
curl -X POST "$FD/tickets/42/messages" \
  -H "Authorization: Bearer $FD_KEY" -H "Content-Type: application/json" \
  -d "{\"body\": \"Log attached\", \"attachments\": [{\"filename\": \"app.log\", \"content_base64\": \"$(base64 -w0 app.log)\"}]}"
```

### List contacts

```
GET /contacts?q=jane&page=1&per_page=25
```

`q` matches name or email (substring). Returns `{ "data": [<contact>], "page", "per_page", "has_more" }`
where a contact is `{ "id", "name", "email", "phone", "created_at" }`.

```sh
curl "$FD/contacts?q=example.com" -H "Authorization: Bearer $FD_KEY"
```

### Get a contact

```
GET /contacts/{id}
```

The contact plus `tickets` (their latest 100 tickets, ticket objects without messages).

### List help-center articles

```
GET /articles?published=true
```

`published` is optional (`true` / `false`). Each article:
`{ "id", "slug", "title", "category", "published", "body_markdown", "url", "updated_at" }`,
where `url` is the public link for published articles (else `null`). Useful for
showing help content in your own app or chatbot.

### Get an article

```
GET /articles/{id-or-slug}
```

```sh
curl "$FD/articles/how-to-reset-your-password" -H "Authorization: Bearer $FD_KEY"
```

---

# Webhooks

flaredesk can POST events to your HTTPS endpoints. Configure them in
**Settings → Webhooks** (admins only): an `https://` URL (no credentials in the URL,
max 500 characters), one or more events, up to 20 endpoints per workspace. A signing
secret (`whsec_…`) is generated for each endpoint. Endpoints can be paused, resumed
and deleted; the last 50 deliveries with status, attempts, HTTP code and error are
listed on the same page.

## Events

| Event | When | `data` |
| --- | --- | --- |
| `ticket.created` | A ticket is created (any channel) | `{ "ticket": <ticket>, "message": <message> }` |
| `ticket.updated` | Status, priority, assignee, tags or subject changed by an agent or the API | `{ "ticket": <ticket>, "changes": ["status", "tags"] }` |
| `message.created` | A reply, note or requester message was added | `{ "ticket": <ticket>, "message": <message> }` |
| `csat.rated` | A requester rated a solved ticket | `{ "ticket": { "id", "number" }, "rating": "good" \| "bad", "comment": string \| null }` |
| `sla.breached` | A ticket went past its SLA target (once per breach) | `{ "ticket": { "id", "number" }, "target": "first response" \| "resolution" \| null }` |
| `ticket.deleted` | Tickets were permanently deleted (spam, GDPR erasure or retention) | `{ "tickets": [{ "id", "number" }], "reason": "spam" \| "erasure" \| "retention" }` |

`changes` contains any of `status`, `priority`, `assignee`, `subject`, `tags`.
`<ticket>` has the same shape as in the API but without `requester`. Note that
`message.created` also covers internal notes (`message.public: false`).

## Request

```
POST <your url>
Content-Type: application/json
User-Agent: flaredesk-webhooks/0.1
X-Flaredesk-Event: ticket.created
X-Flaredesk-Delivery: 2b0c...        (same as "id" in the body)
X-Flaredesk-Timestamp: 1767603600    (Unix seconds)
X-Flaredesk-Signature: sha256=5d41...
```

```json
{
  "id": "2b0c...",
  "event": "ticket.created",
  "created_at": "2026-01-05T09:00:00.000Z",
  "workspace_id": "a4e1...",
  "data": { "ticket": { "number": 42, "...": "..." }, "message": { "...": "..." } }
}
```

## Signature

```
X-Flaredesk-Signature = "sha256=" + hex( HMAC-SHA256( secret, timestamp + "." + rawBody ) )
```

where `timestamp` is the `X-Flaredesk-Timestamp` header value. Verify against the raw
request body (before JSON parsing), compare in constant time, and reject old
timestamps to block replays. The timestamp is regenerated on every attempt, so a
retried delivery carries a fresh timestamp and signature. Use `X-Flaredesk-Delivery`
to de-duplicate.

Node.js (Express) example:

```js
import crypto from 'node:crypto';
import express from 'express';

const SECRET = process.env.FLAREDESK_WEBHOOK_SECRET; // whsec_...
const app = express();

app.post('/flaredesk', express.raw({ type: 'application/json' }), (req, res) => {
  const ts = req.get('X-Flaredesk-Timestamp') ?? '';
  const sig = req.get('X-Flaredesk-Signature') ?? '';
  const expected =
    'sha256=' + crypto.createHmac('sha256', SECRET).update(`${ts}.${req.body}`).digest('hex');

  const ok =
    sig.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) &&
    Math.abs(Date.now() / 1000 - Number(ts)) < 300; // 5 minute tolerance

  if (!ok) return res.status(401).end();

  const event = JSON.parse(req.body.toString('utf8'));
  console.log(event.event, event.data.ticket.number);
  res.status(204).end();
});

app.listen(3000);
```

## Test deliveries

**Send test** next to a webhook in Settings → Webhooks posts a signed `ping` event
(`data: { "message": "Test delivery from flaredesk" }`) right away and records it in
the delivery log; test deliveries are never retried.

## Delivery and retries

- The first attempt is made immediately after the change (in the background of the
  request that caused it).
- Any `2xx` response is success. Everything else is a failure: non-2xx statuses,
  network errors, a 10-second timeout, and **redirects** (they are not followed).
- After a failure the next attempt is scheduled using this backoff
  (`BACKOFF_MS` in `src/lib/webhooks.ts`):

  | After failed attempt | Next attempt in |
  | --- | --- |
  | 1 | 1 minute |
  | 2 | 5 minutes |
  | 3 | 30 minutes |
  | 4 | 2 hours |
  | 5 | 12 hours |

  That is 6 attempts in total; after the 6th failure the delivery is marked `failed`.
- Retries are picked up by the cron trigger, which runs every 5 minutes, so actual
  delays are rounded up to the next cron run (at most 50 due retries per workspace
  per run).
- Delivery order is not guaranteed; use `created_at` and the ticket's `updated_at`.
