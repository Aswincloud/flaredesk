# Security & usability review (hardening lane)

Findings from the overnight hardening pass, newest last. Each fix ships with a
regression test (mostly `test/hardening.test.ts`) unless noted.

Already in good shape when the review started: double-submit CSRF + Origin check
on every browser POST, HttpOnly/Secure/SameSite=Lax cookies, CSRF token rotation
on login, strict CSP (`script-src 'self'`, `frame-ancestors 'none'`), HSTS,
`Referrer-Policy: no-referrer`, nosniff + sandbox CSP + `attachment` on file
downloads (raster-only inline previews, never SVG), hashed session/API/portal
tokens, constant-time token comparisons, PBKDF2 100k.

## Fixes

| # | Area | Finding | Fix |
|---|------|---------|-----|
| 1 | SSRF | Outgoing webhooks and chat notifications accepted any `https://` host, including `127.0.0.1`, `169.254.169.254` (cloud metadata), RFC 1918, `localhost`, `*.internal`. Workers on Cloudflare can't reach those, but self-hosted `workerd` can. Chat posts also followed redirects. | `internalHost()` blocks loopback/private/link-local/CGNAT/multicast IPv4 (incl. decimal/hex forms), local IPv6, internal suffixes and single-label hosts; checked when saving **and** again at send time; chat posts use `redirect: 'manual'`. |
| 2 | CSWSH | `/live` WebSocket upgrade had no Origin check (CSRF tokens don't apply to handshakes). | Reject a foreign `Origin` with 403. |
| 3 | Email spoofing | Inbound mail threaded by `support+N@` / `[#N]` trusted the forgeable `From:`: an outsider could forge the requester and CC themselves onto every future agent reply, or forge a teammate and have text filed as that agent's internal note. | CC additions on replies and "mail from a teammate" now require `authenticatedSender` (envelope match + DMARC/DKIM pass from our MX). Forged mail still threads as a plain message; a forged teammate becomes an "Unverified email…" system note. |
| 4 | Account takeover | Password-reset mail (with a live link) was readable by every admin in Settings → Outbox, so an admin could reset the owner's password. | Mail carrying credentials is flagged `sensitive`: the outbox viewer hides links unless the viewer is the recipient, and the stored copy is redacted once a real driver delivered it. Portal sign-in mails are flagged too. |
| 5 | Authz | Any agent could permanently delete any ticket (and its files) via "Delete as spam". | Agents can still bin untouched junk; tickets with public team replies need an admin. |
| 6 | Off-site links | KB Markdown accepted `[x](/\evil.com)` as a relative link; browsers treat `/\` as `//`, giving an off-site link without `rel=nofollow`. | Relative links may not start with `//` or `/\`. |
| 7 | Abuse | Public KB article views incremented on every hit (reload loop reorders "popular" articles); `/w/:slug/kb-suggest` ran unlimited unauthenticated searches. | One counted view per visitor per article per day; suggestions capped at 120/min per IP. |
| 8 | DoS | The API's 30 MB JSON cap only checked `Content-Length`, which chunked uploads omit. | Check the received body length. (No test: needs a >30 MB streamed body.) |
| 9 | Impersonation | The public web form accepts any email and shows a portal link on screen, so anyone can open a ticket "as" a known customer and read the agent's answer. | Web-form tickets show an "Unverified sender" note to agents until the requester writes from their mailbox. (Kept the on-screen link: it's the spec'd flow.) |
| 10 | Email spoofing (cont.) | Second pass: a forged *new* email could still CC an outsider (who then gets every agent reply); a forged `[#n]` reply cleared the web-form "unverified" note (#9) because the hint only looked for an emailed message. | New-ticket CCs also need an authenticated sender; the hint now keys off `tickets.requester_verified` (migration 0047), set only by authenticated requester mail. |
| 11 | Cross-customer leak via merge | After merging customer B's ticket into A's, B's later replies (old Message-ID or `[#old]`) followed the merge and were stored as **public** messages, visible on A's portal. | Mail from the requester of a ticket merged in from another customer is stored as an internal note. |
| 12 | Merge into impersonated ticket | Merging a customer's genuine ticket into a web-form ticket "from" them moved its public history into a ticket whose on-screen portal link anyone could hold. | When the target is an unverified web-form ticket, merged messages become internal notes. |
| 13 | DoS | Inbound mail had no attachment count cap (thousands of tiny parts → one R2 write each → the whole message fails on subrequest limits). | Capped at `MAX_FILES` (10) like the web form and API. |
| 14 | Authz bypass | New collaborator role: the allowlist guard checked the raw `URL.pathname`, but Hono routes on the percent-decoded path, so a collaborator could `POST /%74ickets/1/update` (change status/assignee, bulk, spam…) or open `/%73ettings`. | Guard uses `c.req.path` (the routed path). |
| 15 | Cron fairness | One cron run walked up to 500 workspaces in fixed creation order: a busy early workspace could burn the invocation's D1/subrequest budget every run and starve later ones; workspaces past #500 never ran. | `cronOrder` rotates the starting workspace every 5-minute tick, so every workspace goes first regularly and all are reached. (A global per-run budget would still be nice for a large hosted install.) |
| 16 | Data at rest in browsers | Signed-in and portal pages had no `Cache-Control`, so ticket pages could be restored from the back/forward or disk cache on a shared computer after logout. | `Cache-Control: private, no-store` on every response to a signed-in agent and on `/p/…` portal pages (unless a route sets its own). |
| 17 | Mail loop | Idle (time-based) rules each treated the other rules' changes as new activity, so two idle rules (e.g. "remind after 48h" + "tag after 96h") re-armed each other forever and kept emailing the customer. | When an idle rule fires, other idle rules that had already handled this quiet spell are marked as having seen the change; not-yet-fired rules still escalate. |
| 18 | Backscatter / mail-bombing | Inbound mail had no limit on auto-acknowledgements, and `From:` is forgeable: an outsider could make the desk send unlimited mails (subject of their choosing, from the workspace's domain) to any third party. The web form had the same hole across rotating IPs. | At most 5 acknowledgements per address per workspace per hour (`MAX_ACKS_PER_HOUR`); the ticket is still filed. (Second pass, `test/hardening2.test.ts` from here on.) |
| 19 | Cross-tenant mail capture | `<slug>@<mail domain>` is resolved before extra inbound addresses, and a slug change only checked other slugs. An admin of workspace B could rename B to `billing` and receive all mail sent to workspace A's `billing@` address. | A slug change is refused when `<slug>@<mail domain>` is another workspace's inbound or extra address. |
| 20 | Persistence after removal | An admin could leave an admin invite pending, then come back through it after being removed or demoted (invites stayed valid for 7 days). A reset link mailed before removal also stayed live. | Removing a member, or demoting an admin, deletes the unaccepted invites they created; removal also deletes their reset links. |
| 21 | Account recovery | Changing the password (the way to lock out someone who got into your mailbox) left already-requested reset links valid for up to an hour. | Password change deletes the user's pending reset links. |
| 22 | Reset-link poisoning | Links in mail (password reset, portal sign-in, ticket links) were built from the request's origin, i.e. the `Host` header. On Cloudflare that is trustworthy; on a self-hosted runtime behind a proxy an outsider could `POST /forgot` for a victim with `Host: evil.example` and have the victim mailed a live reset token on the attacker's site. | Mail links use `PUBLIC_URL` when it is set (`publicOrigin`), falling back to the request origin only when it isn't. README updated. |
| 23 | Privilege escalation (collaborator) | A collaborator may only read tickets and add internal notes, but an authenticated *forwarded* email from one opened a ticket on behalf of whichever customer the forwarded text named (no acknowledgement, so the customer never knows). | Only owners, admins and agents are treated as forwarders; a collaborator's forward is filed as ordinary mail from them. |
| 24 | Blocklist bypass | Blocking a sender dropped their mail and web-form submissions, but a portal link they already held (valid 30 days, including the on-screen web-form link) still accepted replies: 20 per 10 minutes, each a public message that notifies agents and fires rules/webhooks. | Portal replies are refused (403) when the ticket's requester is blocked. Reading the ticket still works. (Third pass, `test/hardening3.test.ts`.) |
| 25 | Rate-limit bypass (self-hosted) | Without `CF-Connecting-IP` (any runtime that is not behind Cloudflare), per-IP limits keyed on the **first** `X-Forwarded-For` entry, which the client writes. Sending a different made-up value per request gave an unlimited budget for login spraying (`login-ip`), `/forgot`, the web form, KB suggestions and KB votes; the value was also stored unbounded as the limiter key. | `clientIp` uses the last entry (the one the nearest proxy appended) and caps the key at 64 chars. With no proxy at all the header is still client-controlled: put a proxy that sets it in front of a self-hosted install. (Fourth pass, `test/hardening4.test.ts`.) |

## Noted, not changed

- **Login lockout as DoS**: login/2FA limits are keyed per account, so anyone can lock an agent out of password login for 15 minutes. A deliberate trade-off against password guessing; revisit with per-IP+account buckets if it bites.
- **Agents can export a contact's GDPR bundle** (admins only can erase/merge). Agents can already see that data; left as is.
- **`/forgot` timing** (second pass): the page answers the same for known and unknown addresses, but a known one does a token insert and a mail send first, which is measurable with the `resend`/`cloudflare` drivers (10 tries/hour per IP). Moving the send into `waitUntil` fixes it but makes the outbox write asynchronous; left for a daytime change.
- **Inbound mail volume**: nothing limits how many tickets one sender can open by email (the web form is 5 per 10 min per IP). `From:` is forgeable, so a per-sender cap is weak and a per-workspace cap would drop real mail; #18 bounds the outgoing side. Use Email Routing rules / the blocklist.
- **Webhook hostnames that resolve to private addresses** (`127.0.0.1.nip.io`, DNS rebinding): `internalHost()` only sees the name. A Worker can't pin DNS; matters only for self-hosted runtimes with internal network access.
- **API keys outlive the admin who created them**: removal revokes that admin's sessions, invites and reset links (#20) but not keys they may have copied. Rotate keys when an admin leaves.
- **Sessions on invite accept / setup / reset**: these issue a new session without deleting one the same browser already held for another user (login does). The old row stays valid until expiry but is no longer referenced by the cookie.
- **Any holder of a Message-ID can post to that ticket by email** (by design, so CC'd people can reply); such mail is stored as a public customer message under whatever `From:` says (forgeable, see #3), never as an agent.

## Usability & accessibility fixes

- Cancelling a `data-confirm` dialog left the submit button disabled until reload (double-submit guard ran anyway).
- Error toasts vanished after 4 s and couldn't be clicked; they now stay until dismissed (labelled close button).
- Live list refreshes no longer replace the table while keyboard focus is inside it; `j`/`k` now move real focus to the row link (screen readers announce it, Enter opens).
- Board drag failures use the app's toast instead of `window.alert`.
- Form-field borders raised to ≥3:1 contrast (WCAG 1.4.11) in light and dark themes.
- Data tables scroll sideways on phones instead of widening the page.
- Ticket sidebar controls have stable ids, so htmx restores focus after the form swaps on change.
- `aria-sort` moved from the sort link to the `<th>`; the `#` column is announced as "Number"; empty action headers labelled "Actions".
- Confirmations added to revoke invite, unblock sender, delete time entry; "revoke" → "Revoke".
- Webhook and custom-field forms keep what was typed on a validation error, and explains that private addresses are refused.
- Organizations page now explains a bad domain instead of "Give the organization a name."
- Command palette input starts `aria-expanded="false"` and tracks whether results are listed (`aria-autocomplete="list"`); tag delete button and confirm now agree.
- `autocomplete` hints on setup/invite forms (`name`, `email`, `new-password`); decorative emoji hidden from screen readers; bell link gets `aria-current`.

## Status

Test count when this pass ended: 293 passing (58 files), typecheck clean.
The remaining items are the deliberate trade-offs listed under "Noted, not changed".

## Second pass (Claude Fable 5.2)

Findings #18-#23 above, each with a regression test in `test/hardening2.test.ts`
that was seen failing before its fix. Also re-checked without finding a defect:
cross-workspace ids on every ticket/contact/settings route, portal token scope
(tickets, attachments, single-ticket links), API key scoping, CSRF exemptions
against percent-encoded paths, CSAT and KB public routes, stored XSS sinks
(`raw()` and user-supplied `href`s), import/backup scoping, 2FA and reset/invite
token handling, the `/live` WebSocket and side-conversation tokens.

Test count when the second pass ended: 302 passing (59 files), typecheck clean.

## Third pass (Claude Fable 5.2)

Short pass (about ten minutes before the 01:40 UTC cut-off), so narrow: re-read
inbound mail threading, webhook URL checks, the rate limiter and every `/p/…`
portal route. One finding, #24, with a test seen failing before the fix. Not
re-checked this pass: agent-side routes, API, KB, settings, import/backup.

Test count when the third pass ended: 303 passing (60 files), typecheck clean.

## Fourth pass (Claude Fable 5.2)

Short pass again (started 01:34 UTC, cut-off 01:40). Read end to end: the REST
API and key lookup, session/CSRF/collaborator guards, Chatwoot hand-off, inbound
mail (routing, threading, side conversations, forwards), address-collision
checks, login/2FA/reset, saved views, attachment and `/live` routes, Markdown,
CSV export and the JSON/CSV import. One finding, #25, with a test seen failing
before the fix. Not re-checked this pass: portal and CSAT routes, KB admin,
contacts/organizations (merge, erase, export), rules, cron, most of settings.

Not verified, worth a daytime look:

- **`authenticatedSender` rests on the receiving server's header being topmost.**
  It trusts the first `Authentication-Results` whose authserv-id is
  `TRUSTED_AUTHSERV_ID`. If the MX does not add (or strip a forged copy of) that
  header on some path, a sender can supply one and pass as authenticated. The
  parser also splits on `;`/whitespace without honouring quoted strings or
  comments, so it relies on the MX never echoing sender-chosen text containing
  `header.d=`/`header.from=`. Confirm against real Email Routing headers.
- `parseForward`'s marker regex is quadratic on long runs of dashes/whitespace;
  only reachable by an authenticated non-collaborator teammate, so not changed.

Test count when the fourth pass ended: 305 passing (61 files), typecheck clean.

## Fifth pass (Claude Fable 5.2, nightly review)

Covered what the fourth pass listed as not re-checked (contacts and
organizations incl. merge/erase/export, rules, KB admin, settings, import) plus
the code added since: single sign-on, portal sign-in, Chatwoot links. Each fix
has a regression test in `test/hardening5.test.ts` or `test/dead-ends.test.ts`
that fails on the previous code.

| # | Area | Finding | Fix |
|---|------|---------|-----|
| 26 | Authz | The rule from #5 (only admins delete tickets the team has answered) looked at one ticket's messages, but splitting and merging move messages between tickets. | A ticket that was split or took part in a merge needs an admin to delete. |
| 27 | Backscatter / mail loop | A rule's *Reply to requester* is automatic mail to an unverified address, yet had none of the acknowledgement's guards from #18. | Same cap per address per hour, never sent in answer to automated mail, and marked `Auto-Submitted: auto-replied`. Skips are logged on the ticket. |
| 28 | Data retention | Erasing a contact, the retention policy and spam deletion removed tickets but not the copies of them kept in the webhook delivery log (still retried while pending). The erased address also stayed in merge notes and CC log entries on other tickets. | `deleteTickets` deletes the deliveries for those tickets; erase also removes deliveries quoting the address and blanks it in those notes and log entries. |
| 29 | Session hygiene | Accepting an invite or finishing a password reset left a session the browser already held for another account valid in the database (listed under "Noted, not changed" above). The password invite path could also be raced by a double submit. | Both rotate the session like login does; the invite is claimed atomically before the account is created. |
| 30 | Link poisoning (cont. of #22) | The failed-2FA alert mail still built its link from the request origin. | Uses `PUBLIC_URL` like every other mail link. |

Re-checked without finding a defect: SSO state/nonce handling, relay replay,
identity linking and unlinking, the workspace picker, portal sign-in scope,
Chatwoot token and link scoping, settings routes (admin gates and id scoping),
account routes, CSAT, notifications, reports, contact import, custom fields,
side conversations, scheduled messages and snooze.

Noted, not changed:

- **Webhook delivery log has no age limit.** Deleting a ticket now removes its
  deliveries (#28), but deliveries for tickets that still exist are kept
  forever. A time-based prune (e.g. finished deliveries older than 30 days)
  would bound the table; left out because it deletes data the owner may want.
- **Workspace import**: contacts are not capped or validated like tickets are
  (admin-only; a large file can run out of query budget part-way).
- **`/setup` on a fresh install** is first come, first served, and two
  simultaneous submissions can both succeed. Deploy and set up in one go.
- **Public help-center search** (`/w/<slug>/kb?q=`) is not rate limited the way
  suggestions are (#7); it costs about what the unfiltered page does.

Test count when the fifth pass ended: 396 passing (66 files), typecheck clean.

HARDENING EXHAUSTED

## Sixth pass (Claude Fable 5.2, nightly review 2026-12-23)

Looked for input that makes the Worker fail or burn CPU rather than for new
authorization gaps (none found). Regression tests are in
`test/nightly-2026-12-23.test.ts`; 17 of the 18 fail on the previous code.

| # | Area | Finding | Fix |
|---|------|---------|-----|
| 31 | Resource exhaustion | Email addresses had no length limit before they were validated, stored or used as rate-limiter keys, and the per-account login/reset buckets were written even when the per-IP bucket was already spent. | `EMAIL_RE` refuses anything over 254 characters before the rest of the pattern runs; login and `/forgot` check the IP bucket first; requester names from the web form and inbound mail are capped at 200 characters. |
| 32 | CPU exhaustion | Quoted-reply folding, the HTML-to-text flattener and Markdown link matching were quadratic on crafted input (the first two reachable from the web form and inbound mail; folding runs on every ticket render). | Single-pass rewrites; link labels bounded. |
| 33 | Unhandled input | `sort` and locale lookups used `in`, so names inherited from `Object.prototype` passed as valid keys (a 500 on the ticket list and API). A form body that could not be parsed was a 500 on every browser POST. | `Object.hasOwn`; unparseable form bodies answer 400. |
| 34 | Data minimisation | The per-contact export listed file names of attachments on internal notes (including messages a merge had turned into notes). | Only attachments of public messages, as in the portal. |
| 35 | Caching / indexing | Survey, invite and password-reset pages are opened by a secret link but lacked the `no-store` / `noindex` treatment of portal pages (#16). | Same headers as the portal. |

Test count when the sixth pass ended: 421 passing (67 files), typecheck clean.
