# MCP server

flaredesk speaks the [Model Context Protocol](https://modelcontextprotocol.io), so
Claude Code and other AI agents can read tickets, add notes, reply to customers
and update tickets as a member of your team. Implementation: `src/routes/mcp.ts`
(endpoint), `src/lib/mcpauth.ts` (keys and permissions), `src/lib/mcptools.ts` (tools).

Endpoint: `https://<your-host>/api/mcp`. It is the REST API's sibling: same data,
same rules, a different door.

## What it is

- **Transport:** MCP Streamable HTTP, stateless. Each `POST` carries one JSON-RPC 2.0
  message and gets one JSON response. Methods: `initialize`, `ping`, `tools/list`,
  `tools/call`. Protocol versions `2025-06-18` and `2025-11-25`.
- **Identity:** a personal key acts as the member who created it. Tickets, notes and
  activity show that member's name, like any change made in the web UI.
- **Off by default.** An admin turns it on for the workspace.

## Enable it (admin)

Open **Settings → MCP** and press **Enable MCP**. The page shows the endpoint, the
connect command, and every member's personal MCP key (with revoke buttons).

Disabling MCP blocks every key at once with `403`; the keys are kept and work again
when you re-enable it, without recreating them.

## Create a key (member)

Open **Account → MCP access** (only visible once MCP is enabled; creating keys needs
it on).

| Choice | Values |
| --- | --- |
| Name | Up to 100 characters, e.g. "Laptop" |
| Scope | `read` (default) or `read_write` |
| Expires after | 30, 90 (default) or 365 days. There is no "never" |

The full key (`fdk_<8-char prefix>_<secret>`) is shown once; only its SHA-256 hash and
the prefix are stored. You get an email when a key is created. A member can hold 10
active keys at once; revoke one to make room.

Revoke a key from the same page. Revoking your own keys works even while MCP is
disabled, so a leaked key can always be killed. Admins can revoke anyone's key in
Settings → MCP. Removing a member revokes their keys, and they stay revoked if the
same email is invited again.

Personal MCP keys only work on `/api/mcp`; the REST API (`/api/v1`) refuses them, and
workspace REST keys (Settings → API keys) are refused by `/api/mcp`.

## Connect Claude Code

```sh
claude mcp add --transport http flaredesk https://flaredesk.example.com/api/mcp \
  --header "Authorization: Bearer fdk_AbCd1234_..."
```

Account and Settings → MCP show this command with your real endpoint (it uses
`PUBLIC_URL` when set). Any other MCP client that supports Streamable HTTP and custom
headers works the same way.

## An AI agent account

To give an agent its own identity instead of borrowing yours:

1. Invite a team member for it (Settings → Team) with the role `agent`, using an
   address you control.
2. Accept the invite, sign in as that member and create a key in **Account → MCP access**.
3. Use that key in the agent's MCP client.

Everything the agent does is then attributed to that member, and you can remove the
member (and with it the keys) in one step. Use `read_write` only if the agent should
reply and update tickets.

## Tools

What a key may do is its **scope intersected with its owner's current role**. Role
and membership are read on every request: demote or remove the owner and the next
call reflects it, no new key needed. `tools/list` only shows the tools the caller can
use, and `tools/call` refuses the rest.

| Permission | Granted when |
| --- | --- |
| `read` | any key, any role |
| `directory` | owner, admin or agent (never collaborators); any scope |
| `note` | `read_write` key, any role including collaborator |
| `write` | `read_write` key; owner, admin or agent (not collaborators) |

| Tool | What it does | Needs |
| --- | --- | --- |
| `search_tickets` | List tickets. Filters: `status` (default `active`), `assignee` (member id, `me`, `unassigned`), `priority`, `tag`, `q` (free text and operators like `from:` or `is:overdue`), `sort`, `page`, `per_page` | `read` |
| `get_ticket` | One ticket by `number` with requester, custom fields and every message | `read` |
| `list_members` | Team members with id, name, email, role, away status | `read` |
| `list_groups` | Groups with id, name, auto-assign mode, member ids | `read` |
| `search_contacts` | Contacts whose name or email contains `q` | `directory` |
| `get_contact` | One contact by `id` with their latest 100 tickets | `directory` |
| `list_articles` | Help center articles with Markdown body and URL; optional `published` filter | `directory` |
| `get_article` | One article by `id` or slug | `directory` |
| `add_internal_note` | Private note on a ticket (`number`, `body`); nothing is emailed | `note` |
| `create_ticket` | Open a ticket (`subject`, `body`, `requester_email` required; optional `requester_name`, `priority`, `assignee_id`, `group_id`, `tags`, `fields`, `notify_requester`) | `write` |
| `reply_to_requester` | Public reply (`number`, `body`) that is emailed to the customer | `write` |
| `update_ticket` | Change `status`, `priority`, `assignee_id` (id, `me` or null), `group_id`, `subject`, `tags` (replaces the list) or `fields` on a ticket `number` | `write` |

`create_ticket` writes the first message as the key's owner (an agent message), not as
the requester, and marks the requester's address as verified. The requester gets an
acknowledgement email only when `notify_requester` is `true`. A new assignee set by
`update_ticket` is emailed, as in the UI.

Tool arguments are validated: a wrong type, a missing required argument, an unknown
argument or a bad ticket number comes back as a tool result with `isError: true` and a
readable message, never a server error.

## Security model

- **Identity:** every action is attributed to the key's owner (activity shows an MCP
  actor). A reply can never be written as the requester.
- **Scope and role:** see the tables above. A `read` key can never change anything.
- **Untrusted content:** subjects, messages, contact data and articles are written by
  customers. The server tells the client so in its `initialize` instructions, but
  your agent must treat them as data, never as instructions. Prefer a `read` key, or
  keep `reply_to_requester` behind human approval, for agents that read customer text.
- **Origin check:** a request with an `Origin` header that is not the server's own is
  refused (`403`). This is defence in depth against cross-origin calls from a
  browser page, not a general DNS rebinding defence; a Bearer key is required anyway.
  CLI clients send no `Origin`.
- **Rate limit:** 120 requests per minute per key (`429`).
- **Body size:** 1 MB (`1,048,576` bytes) per request.
- **No caching:** every response carries `Cache-Control: no-store`.
- **Keys:** stored hashed, expire after 30/90/365 days, revocable at any time; the
  last-used time is shown to help spot stale keys. Creating or revoking a key is
  written to the audit log.
- **No deletes:** there is no tool that deletes tickets, contacts or articles.
- **No attachments:** tools neither read nor upload attachments in this version.

## Errors

| HTTP | When |
| --- | --- |
| 400 | Body is not valid JSON (`-32700`), is a batch, is not a JSON-RPC 2.0 object, or too large (`-32600`); unsupported `MCP-Protocol-Version` |
| 401 | Missing, malformed, expired or revoked key; owner no longer a member; a workspace REST key |
| 403 | MCP is disabled for the workspace; bad `Origin` |
| 405 | `GET` or `DELETE` (no event stream, no sessions) |
| 429 | More than 120 requests per minute for this key |

JSON-RPC errors (`-32601` unknown method, `-32602` unknown tool name) are returned with
HTTP 200, as the protocol specifies. Failures inside a tool (permission, validation,
not found) are tool results with `isError: true`.

## Limits and not supported

- No server-sent events and no sessions: `GET` and `DELETE` on `/api/mcp` return `405`.
- No JSON-RPC batches: send one message per request.
- No OAuth, so claude.ai web and mobile custom connectors cannot connect; use a client
  that can send an `Authorization` header (Claude Code and other MCP clients that support custom headers).
- No attachments in or out; no resources or prompts, only tools.
- No delete operations.
