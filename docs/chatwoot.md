# Chatwoot hand-off

Chatwoot is great for live conversations; flaredesk is for work that needs a ticket
number, an owner, an SLA and an email trail. The integration turns Chatwoot
conversations into flaredesk tickets and keeps appending new messages to them.
Implementation: `src/channels/chatwoot.ts`.

## 1. Generate the integration URL

In flaredesk, as an admin: **Settings → Email & channels → Chatwoot**.

1. Optionally fill in **Chatwoot base URL**, e.g. `https://chat.example.com`
   (must be `https://`). It is used to link each ticket back to its conversation:
   `<base>/app/accounts/<account_id>/conversations/<conversation_id>`. The link is
   shown on the ticket and returned as `external_url` by the API.
2. Tick **Generate a new integration URL** (ticked by default the first time) and
   save. The URL is shown once:

   ```
   https://<your-host>/integrations/chatwoot/cw_<random>
   ```

   The token in the URL is the only credential; only its SHA-256 hash is stored.
   Generating a new URL invalidates the old one. Saving with the box unticked only
   updates the base URL.
3. Optionally paste a **Chatwoot API access token** (an agent-bot token or an
   agent's access token from their Chatwoot profile). With it and the base URL set,
   replies a customer writes through a ticket link are copied back into the
   conversation as a private note (see [Replies copied back to
   Chatwoot](#replies-copied-back-to-chatwoot)). The field is write-only: the page
   only shows whether a token is *set* or *not set*; leave it blank to keep the
   current one, or tick **Remove the API access token** to clear it.

## 2. Configure the webhook in Chatwoot

In Chatwoot: **Settings → Integrations → Webhooks → Add new webhook**.

- **Webhook URL**: the URL from step 1.
- **Events**: `Conversation Created` and `Message Created`. Other events are accepted
  but ignored.

Chatwoot account webhooks fire for every conversation in the account, so every
conversation with an identifiable contact becomes a ticket. If you only want to hand
over selected conversations, don't add an account webhook; instead call the endpoint
yourself (from a script, a Chatwoot automation's webhook action, a dashboard app…)
using the simple JSON shape below. Payloads whose `event` is anything other than
`conversation_created` or `message_created` are ignored, so a custom caller should
either use one of those shapes or omit `event` entirely.

## Endpoint

```
POST /integrations/chatwoot/<token>
Content-Type: application/json
```

No other authentication; CSRF checks do not apply to this path. Limited to 300
requests per minute per workspace.

| Status | Body | Meaning |
| --- | --- | --- |
| `201` | `{ "action": "created", "ticket": 42 }` | New ticket |
| `200` | `{ "action": "appended", "ticket": 42 }` | Message added to an existing ticket |
| `200` | `{ "action": "exists", "ticket": 42 }` | Conversation already has an open ticket; nothing to add |
| `200` | `{ "action": "ignored" }` | Event/payload not relevant (see below), or a link-only call with no open ticket |
| `400` | `{ "error": "body must be JSON" }` | |
| `404` | `{ "error": "not found" }` | Unknown or malformed token |
| `429` | `{ "error": "rate limited" }` | |

With `"portal_link": true` in a simple JSON payload, `created`, `appended` and
`exists` answers also carry `"portal_url"` (see [Ticket links](#ticket-links)):

```json
{ "action": "created", "ticket": 42, "portal_url": "https://flaredesk.example.com/p/Vb3…" }
```

## Supported payloads

### `conversation_created` (Chatwoot webhook)

Fields read:

| Chatwoot field | Used as |
| --- | --- |
| `account.id` (or `account_id`) | part of the conversation reference |
| `display_id` (or `id`) | conversation id |
| `meta.sender.email` / `name` / `phone_number` | requester (contact) |
| `additional_attributes.mail_subject` | ticket subject (email inboxes) |
| first non-private entry of `messages[].content` | first message |

### `message_created` (Chatwoot webhook)

| Chatwoot field | Used as |
| --- | --- |
| `conversation.display_id` (or `conversation.id`) | conversation id |
| `conversation.meta.sender` (falls back to `sender` for incoming messages) | requester |
| `message_type` | `incoming` = from the customer, `outgoing` = a Chatwoot agent |
| `private` | `true` = Chatwoot private note |
| `sender.name` | author name |
| `content` | message body |

### Simple JSON (scripts and custom callers)

Any JSON object **without** an `event` field:

```json
{
  "email": "jane@example.com",
  "name": "Jane Doe",
  "phone": "+15550100",
  "subject": "Refund for order 1001",
  "body": "Customer wants a refund, see chat.",
  "conversation_id": 812,
  "account_id": 1,
  "conversation_url": "https://chat.example.com/app/accounts/1/conversations/812",
  "priority": "high",
  "portal_link": true,
  "note": "Bot summary: refund requested for order 1001."
}
```

| Field | Meaning |
| --- | --- |
| `email`, `name`, `phone` | Requester (contact) |
| `subject` | Ticket subject (on create) |
| `body` | Message: the first message on create, otherwise appended as a requester message. The requester sees it in the portal, so keep agent-only text out of it. |
| `note` | Internal note added **on create only** (a bot's summary, links for agents). Never shown to the requester. |
| `append_only` | `true` (also accepted on Chatwoot event payloads): only add to the conversation's open ticket; never create one (returns `ignored`). For callers that mirror a conversation they believe is ticketed. |
| `lookup` | `true`: read-only. Returns the conversation's ticket and its `status`: the one new messages would go to, or the latest closed one if none is open. `ignored` if it never had one. Writes nothing, whatever else is sent. Add `portal_link` for a link. |
| `reopen` | `false` (also accepted on Chatwoot event payloads): add the message without reopening a solved, pending or on-hold ticket or waking a snoozed one. For messages that ask for nothing ("ok, thanks"). |
| `conversation_id`, `account_id` | Conversation reference (see below) |
| `conversation_url` | Link back to the conversation |
| `priority` | `low`, `normal`, `high` or `urgent`. Used **on create only**, and the SLA due times are computed for it. Any other value is ignored (the ticket gets `normal`); it is never an error. |
| `portal_link` | `true` (the JSON boolean) to get a ticket link back as `portal_url`. |

All fields are optional, but at least one of `email`, `phone`, `name` is required
to create a ticket.
`conversation_url` is only used if it starts with `https://`; otherwise the link is
built from the base URL. An invalid email is stored as no email. Without
`conversation_id` every call creates a new ticket.

```sh
curl -X POST "https://flaredesk.example.com/integrations/chatwoot/cw_XXXXXXXX" \
  -H "Content-Type: application/json" \
  -d '{"email":"jane@example.com","name":"Jane Doe","subject":"Refund for order 1001","body":"Customer wants a refund.","conversation_id":812,"account_id":1}'
```

## Ticket links

Customers on WhatsApp, Instagram and other chat channels often have no email
address, so they can't ask for the portal's emailed sign-in link. A bot can give
them a link to their one ticket instead.

Add `"portal_link": true` to a simple JSON call. A `created`, `appended` or
`exists` answer then includes:

```json
"portal_url": "https://<PUBLIC_URL>/p/<token>"
```

The link is built from the configured `PUBLIC_URL`. It opens only that ticket: the
customer sees its public messages, can reply, mark it solved and rate it.

**Link only.** To get a link for a conversation without adding anything, send
`conversation_id` (and `account_id`) with `portal_link` and no `body`:

```sh
curl -X POST "https://flaredesk.example.com/integrations/chatwoot/cw_XXXXXXXX" \
  -H "Content-Type: application/json" \
  -d '{"conversation_id":812,"account_id":1,"portal_link":true}'
```

| Situation | Status | Body |
| --- | --- | --- |
| The conversation has an open (non-closed) ticket | `200` | `{ "action": "exists", "ticket": 42, "portal_url": "https://…/p/…" }` |
| No open ticket | `200` | `{ "action": "ignored" }` |

A link-only call never appends a message and never creates a ticket, even if it
carries `email` / `name` / `phone`.

Every call with `portal_link` creates a **new** link; earlier links keep working
until they expire. The usual rate limit (300 requests per minute per workspace)
applies.

Security notes:

- The token in the link is 256 bits of randomness. Only its SHA-256 hash is
  stored, so the link can't be recovered from the database.
- It opens **one ticket only**: not the contact's other tickets, and it can't
  open new requests.
- Only **public messages** are shown; internal notes (including Chatwoot private
  notes) never are.
- It **expires after 30 days**.
- **Anyone holding the link** can read that one ticket and reply to it as the
  customer. Send it only into the customer's own conversation. Portal pages are
  sent with `X-Robots-Tag: noindex, nofollow` and `Cache-Control: private,
  no-store`, so a link pasted somewhere public is not indexed or cached.
- The endpoint never returns a link to all of a contact's tickets.

## Replies copied back to Chatwoot

When a customer replies through the portal (a ticket link, the emailed portal
link or the Google / Microsoft portal sign-in) on a ticket that came from a
Chatwoot conversation (`external_ref` `chatwoot:<account_id>:<conversation_id>`),
and the workspace has both the Chatwoot base URL and an API access token set,
flaredesk posts:

```
POST <chatwoot_base_url>/api/v1/accounts/<account_id>/conversations/<conversation_id>/messages
api_access_token: <token>
Content-Type: application/json

{ "content": "Customer replied on ticket #42 via the ticket link:\n\n<text>",
  "message_type": "outgoing", "private": true }
```

- It is a **private note**, so Chatwoot never sends it to the customer (they wrote
  it themselves).
- It happens after the portal has answered, with a 5-second timeout and no
  redirects; a failure is logged (host, ticket number and status, never the
  token) and never affects the customer's reply.
- Only portal replies are copied. Messages that arrive from Chatwoot are never
  posted back, so the two can't loop.
- Attachments stay in flaredesk; only the text is copied.
- Tickets without a Chatwoot account id (`account_id` missing, stored as `0`) are
  not copied.

## How conversations map to tickets

- A conversation maps to a ticket through the reference
  `chatwoot:<account_id>:<conversation_id>` (stored as the ticket's `external_ref`).
  The account id defaults to `0` when absent.
- If a **non-closed** ticket with that reference exists, the message is appended:
  - `incoming` → public message from the requester. Like any requester reply it
    reopens a `pending` / `on_hold` / `solved` ticket and notifies the assignee.
  - `outgoing` → public agent message authored `<agent name> (Chatwoot)`. It counts as
    the first response for SLA purposes.
  - private note → internal note.
- Otherwise, an `incoming` message (or a conversation / simple payload) **creates** a
  ticket: channel `chatwoot`, status `new`, priority `normal`, subject from the payload
  or `Chatwoot conversation #<id> with <name>`. If the previous ticket for the
  conversation was closed, a new one is created.
- Messages arriving from Chatwoot are **never emailed** to the requester (Chatwoot
  already delivered them) and no auto-acknowledgement is sent for Chatwoot tickets.
  Replies an agent writes **in flaredesk** are emailed to the requester as usual, if
  the contact has an email address.
- `conversation_created` for a conversation that already has a ticket returns
  `exists` when it carries no message, otherwise appends the message.

## What is ignored

- Events other than `conversation_created` and `message_created`
  (`conversation_status_changed`, `conversation_updated`, `message_updated`,
  `webwidget_triggered`, …).
- `message_created` with a `message_type` other than `incoming` / `outgoing`
  (activity and template messages).
- Outgoing messages and private notes for a conversation that has no open ticket.
- Payloads with no contact email, phone or name.
- Attachments: only text content is imported.

## Notes

- Chatwoot does not sign its webhooks; treat the integration URL as a secret and
  regenerate it if it leaks. Whoever holds it can also create ticket links for
  any conversation that has an open ticket.
- The Chatwoot API access token is stored in the database as is (flaredesk has
  to send it). It is never shown again after saving and never logged; use a
  bot token with access to the inbox only, and remove or rotate it if needed.
- There is no de-duplication by Chatwoot message id. If you subscribe to both
  events, the first customer message can arrive twice (once inside
  `conversation_created`, once as `message_created`); subscribe to `Message Created`
  only if that bothers you – the first incoming message then creates the ticket.
