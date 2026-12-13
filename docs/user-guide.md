# flaredesk user guide

For agents and admins. Self-hosting is covered in [self-hosting.md](self-hosting.md),
the API in [api.md](api.md).

## Getting started (admins)

After setup you land on **Settings → Getting started**, a checklist that tracks
inviting your team, connecting your support email and getting the first ticket.
**Add sample tickets** fills the inbox with five realistic tickets (tagged
`sample`, never emailed); **Remove sample data** deletes exactly those again.

## Signing in

Agents sign in with their email and password. If your install has single
sign-on, the login page also shows **Continue with Google** and/or **Continue
with Microsoft**:

- **You already have an account** and the Google/Microsoft account uses the same
  email address: just click the button. The first time, flaredesk links that
  account to yours (only if Google/Microsoft has verified the address).
- **Your Google/Microsoft address is different** (or Microsoft says it isn't
  verified): sign in with your password once, open **Account → Sign in with
  Google or Microsoft** and click **Link Google** / **Link Microsoft**. Within
  15 minutes of signing in no password is needed; after that, enter your
  current password (or sign in again). Each provider can be linked once; to
  switch accounts, unlink first. You get an email whenever an account is linked.
- **You were invited**: on the invite page choose **Accept with Google** /
  **Accept with Microsoft** instead of a password. Sign in with exactly the
  invited address. You won't have a password then; set one any time with
  **Forgot your password?** on the login page.
- **You belong to several workspaces**: after signing in you pick one.
- **Two-factor** still asks for your code after Google/Microsoft.
- Without an invite, SSO does not get you in: ask an admin to invite you.

The account page lists linked accounts with when they were linked and last used.
**Unlink** removes one; if you have no password, flaredesk won't let you remove
the last one until you set a password. Removing an agent from the team also
removes their linked accounts. Sign-ins, links and unlinks show up in
**Settings → Audit log**.

## Working tickets

**Overview** is your start page: your open, unassigned and overdue counts,
today's numbers, your queue ordered by due time, notifications and followed
tickets.

**The list.** Quick views at the top show counts: *All active*, *Mine*,
*Unassigned*, and *Overdue* when an SLA target has passed. Each row shows a
preview of the latest message; a dot means the requester wrote last and is
waiting on you, and a bold subject means they wrote since you last opened the
ticket. **Board view** shows the same queue as columns by status; drag cards
between columns (or use each card's *Move to* menu).
Requester emails fold quoted history behind *Show quoted text*; mail marked
*Importance: High* arrives as high priority. Pending and on-hold tickets pause
the resolution SLA. Filter by status, assignee, group, priority or tag,
or type in the search box. Search covers subjects, requester names/emails and
every message (full text, any word order, prefixes). Operators narrow further:

| Operator | Meaning |
| --- | --- |
| `status:open` (`new`, `pending`, `on_hold`, `solved`, `closed`, `all`) | status |
| `priority:high` | priority |
| `tag:billing` | has tag |
| `from:alice@acme.com` / `from:acme.com` | requester address or domain |
| `is:unassigned`, `is:mine` | assignment |
| `is:overdue` | an SLA target has passed |

**Saved views.** Any filter can be saved as a view (★). Admins can share views
with the whole team (◆).

**Bulk actions.** Tick rows (or press `x` on the selected row) to change status,
priority, assignee or add a tag on up to 50 tickets at once.

**The ticket page.** Reply publicly or add an internal note (`r` / `n`). Macros
insert prepared text with the requester's name and ticket number filled in.
**Send & solve** replies and solves in one go; `Ctrl/⌘ + Enter` sends; **Send
later** schedules the reply or note (it shows above the composer with *Send now*
and *Cancel*). Drafts are kept in your browser if you navigate away. If a colleague is on the same
ticket you'll see "Sam is viewing" or "Sam is replying…" above the thread.

The sidebar has status, priority, group, assignee and tags (saved as you change
them), custom-field **Details**, **Snooze** (park the ticket until later; it
comes back on its own or when the requester replies), **Linked tickets** (link
related tickets, merge a duplicate into another ticket), and the requester panel
with their other tickets, **CC** (people copied on replies) and **Mark as spam**.

**Ask a third party.** In the sidebar, *Ask a third party* emails a vendor or
another team about the ticket; their reply lands on the ticket as an internal
note. **Forwarding** a customer's email to your support address opens a ticket
for that customer (with a note saying you forwarded it).

**Duplicates.** If the same requester has another open ticket from the same
week, the ticket shows *Possible duplicate* with a one-click merge.

**Merge and split.** Merging moves all messages into the other ticket and closes
this one; email replies to the old thread land on the survivor. If the two
tickets have different requesters, the moved messages become internal notes so
neither customer sees the other's conversation. **Split** on a message turns it
into a new ticket for the same requester.

**Mentions, following and notifications.** Write `@name` in an internal note to
notify a teammate. **☆ Follow** a ticket (or just write on it) to hear about new
messages. The bell shows your assignments, requester replies, mentions, followed
tickets, SLA warnings (30 minutes before a target) and breaches.

**Your account.** Set your name and signature (appended to public replies),
mark yourself **away** (round-robin groups skip you), change your password,
turn on **two-factor authentication** (any authenticator app; keep the recovery
codes somewhere safe), and sign out other devices. On a phone, use your
browser's *Add to Home Screen* to open flaredesk like an app.

**MCP access.** When an admin has turned MCP on (Settings → MCP), **Account → MCP
access** lets you create personal keys so an AI assistant such as Claude Code can
work tickets as you. Pick a name, a scope (*read only* is the default, or *read and
write*) and an expiry (30, 90 or 365 days); the key is shown once, together with the
`claude mcp add` command to paste. You can hold up to 10 active keys and revoke any
of them, even while MCP is off. See [mcp.md](mcp.md).

## Keyboard shortcuts

`?` shows them all: `j`/`k` move, `o`/`Enter` open, `x` select, `/` search,
`r` reply, `n` note, `c` new ticket, `g t` tickets, `Esc` leave a field.
**Ctrl/⌘ K** opens a command palette: type a ticket number, words from a
subject or a page name. Under **Account** you can turn on desktop
notifications for new tickets (per browser).

## Admin settings

| Section | What it does |
| --- | --- |
| General | Name, slug, auto-acknowledgement (with optional custom text), CSAT surveys (optionally delayed), AI triage, customer language, auto-close days, data retention; **branding** (accent colour and logo on customer pages) |
| Team | Invite links, roles (owner/admin/agent/collaborator — collaborators read tickets and add internal notes only, are never assigned), remove members |
| Groups | Teams with auto-assignment (round robin or least busy); default group for new tickets |
| SLA | First-response and resolution targets per priority; business hours (time zone, weekly schedule, holidays). The resolution clock pauses while a ticket is pending or on hold |
| Macros | Canned responses with placeholders (`{{requester.first_name}}`, `{{ticket.number}}`, …); can also set a status, add tags and assign the ticket to whoever uses them |
| Rules | When a ticket is created/updated, goes past its SLA target or has been quiet for N hours and conditions match (incl. requester organization) → set priority/status, assign, move to group, add/remove tag, add note, reply to the requester (with placeholders) |
| Ticket fields | Custom text/number/dropdown fields, optionally on the public web form |
| Tags | Rename, merge or delete tags across all tickets |
| Email & channels | From and inbound address, more addresses routed to groups (billing@ → Billing), help-button snippet for your website, chat notifications (Slack/Mattermost/Rocket.Chat incoming webhook), Chatwoot integration URL and optional API access token (copies portal replies back to Chatwoot) |
| API keys / Webhooks | Integrations (see api.md). API keys are *read only* (default) or *read and write* |
| MCP | Turn the MCP server on or off for the workspace, copy the connect command, see and revoke every member's personal MCP key (see mcp.md) |
| Outbox | Every email flaredesk sent (or would send, with the `log` driver) |
| Blocked senders | Addresses/domains whose mail and web-form requests are dropped |
| Audit log | Every ticket and settings change |
| Import & export | Daily backups to R2 (last 7, downloadable), whole-workspace JSON export/import, CSV ticket import from other tools |

**Rules tips.** Update rules fire when a ticket *starts* matching (e.g. becomes
urgent), so they never undo a later manual change. A dropdown field shown on the
web form (e.g. *Topic*) plus a rule on it is an easy way to route requests.
"Quiet" rules (e.g. *pending, quiet for 72 hours → reply "any news?", add tag*) fire once per
quiet spell; any later activity on the ticket starts a new one.
*Reply to requester* is automatic mail, so it follows the same rules as the
acknowledgement: at most 5 per address per hour, never as the answer to a new ticket that came from
automated mail (auto-replies, bounces, mailing lists), and marked `Auto-Submitted`. A
skipped reply shows in the ticket's activity log; the rule's other actions
still apply.

## Customers

Requesters write by email or the web form (`/w/<slug>/new`), which suggests
help-center articles as they type. They follow their requests in the portal via
magic links (no account), can reply, add files, and mark a request resolved.

**Signing in to the portal with Google or Microsoft.** If your install has single
sign-on, the portal page (`/w/<slug>/portal`) also shows **Continue with
Google** / **Continue with Microsoft** next to *Email me a link*. It leads to the
same place as the emailed link: the customer's own requests (matched by their
email address in your workspace) and **Open a new request**, never anyone
else's tickets. Someone who has never written in gets an empty list and can open
their first request. Google/Microsoft must have verified the address; if not, or
if the sender is blocked, the page says so and the email link remains. Signing
in here never opens the agent app, even with a teammate's address.
After a ticket is solved they get a one-click satisfaction survey; a *bad* rating
notifies the assignee right away so they can follow up.

**Help button.** Settings → Email & channels shows a one-line `<script>` snippet.
Pasted into your website it adds a floating *Help* button (in your brand colour)
that opens the web form in a popup. `data-label`, `data-color` and
`data-position="left"` on the tag customise it.

**Live replies.** While a request is open, the portal page refreshes the
conversation every 15 seconds, so a customer who just wrote in sees the answer
arrive without reloading.

**Help center.** Write articles under **Help center** (Markdown subset);
published ones appear at `/w/<slug>/kb`.

**Contacts and organizations.** Browse requesters under **Contacts** (admins
can import a CSV with email, name, phone, organization); each
contact page can export everything the person can see (GDPR access) and admins
can erase a contact with all their tickets (GDPR erasure). Contacts also have
internal notes, shown to agents on every ticket from that person. **Organizations**
group people by company: everyone whose email matches the organization's domain
joins it automatically, and its page shows all their tickets. Admins can put an
organization on a faster SLA (25/50/75% of the standard targets) for VIP customers. Duplicate contacts
(same person, two addresses) can be merged from the contact page.

**Languages.** Settings → General → *Language for customer pages* switches the
web form, portal, help center, satisfaction pages and the emails customers get
to English, German, French or Spanish.

## Reports

Volume per day, median/average first-response and resolution times, SLA
compliance, CSAT, and breakdowns per agent, tag and channel for 7/30/90 days,
with a CSV export of the tickets. The per-agent table includes **time logged**.

## Time tracking and summaries

Each ticket has a **Time** card: log `30m`, `1h 15m` or `1:30` with an optional
note. Agents can delete their own entries, admins anyone's. Totals per agent are
in Reports; entries travel with the JSON export.

Under **Account → Email notifications** agents can opt in to a **daily summary**
email at 8:00 (business-hours time zone, else UTC): their queue with overdue
markers plus yesterday's numbers.
