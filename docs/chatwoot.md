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
| `200` | `{ "action": "ignored" }` | Event/payload not relevant (see below) |
| `400` | `{ "error": "body must be JSON" }` | |
| `404` | `{ "error": "not found" }` | Unknown or malformed token |
| `429` | `{ "error": "rate limited" }` | |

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
  "conversation_url": "https://chat.example.com/app/accounts/1/conversations/812"
}
```

All fields are optional, but at least one of `email`, `phone`, `name` is required.
`conversation_url` is only used if it starts with `https://`; otherwise the link is
built from the base URL. An invalid email is stored as no email. Without
`conversation_id` every call creates a new ticket.

```sh
curl -X POST "https://flaredesk.example.com/integrations/chatwoot/cw_XXXXXXXX" \
  -H "Content-Type: application/json" \
  -d '{"email":"jane@example.com","name":"Jane Doe","subject":"Refund for order 1001","body":"Customer wants a refund.","conversation_id":812,"account_id":1}'
```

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
  regenerate it if it leaks.
- There is no de-duplication by Chatwoot message id. If you subscribe to both
  events, the first customer message can arrive twice (once inside
  `conversation_created`, once as `message_created`); subscribe to `Message Created`
  only if that bothers you – the first incoming message then creates the ticket.
