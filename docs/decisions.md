# Decisions

Decisions made while building unattended. Newest last.

1. **Tenant scoping via `Scoped` helper** (`src/lib/db.ts`): every tenant query must
   contain `workspace_id = ?1` (or insert it first); the helper binds `?1` and throws
   otherwise. Only a handful of lookups are unscoped by necessity (session by token
   hash, login by email, invite/portal/API-key by token hash, public form by slug),
   each commented.
2. **`workspaces.workspace_id` = `id`** so the scoping rule has no exceptions.
3. **PBKDF2-SHA256 at exactly 100k iterations**: Workers caps PBKDF2 at 100k and the
   spec asks for ≥100k.
4. **CSRF**: double-submit cookie (`fd_csrf`) + `_csrf` form field / `X-CSRF-Token`
   header, plus Origin check. `/api/*` and `/integrations/*` are exempt (bearer tokens).
5. **Rate limiting** with a fixed-window counter table in D1 (no extra services).
6. **Login across workspaces**: the same email may exist in several workspaces; the
   first workspace whose password matches wins (v0.1 has no workspace switcher).
7. **Timestamps** are epoch milliseconds everywhere.
8. **Message HTML is generated, never accepted**: bodies are stored as text and
   rendered by escaping + linkifying (`textToHtml`). Inbound HTML-only mail is
   flattened to text. Sanitising becomes escaping, which is hard to get wrong.
9. **Email threading trust**: In-Reply-To/References (unguessable Message-IDs)
   thread from any sender; plus-address `slug+N@` and `[#N]` subject only thread
   when the sender is the ticket's requester, otherwise a new ticket is opened.
   Mail from a workspace agent to a ticket is stored as an internal note. Replies
   to *closed* tickets open a new ticket.
10. **Portal links from the web form are ticket-scoped**: the submitter's email is
    unverified, so the on-screen link only opens that ticket. Full-history links
    go only to the mailbox (auto-ack, reply emails, "email me a link").
11. **Attachments** are always served `Content-Disposition: attachment`, nosniff,
    `CSP: sandbox`; only a short allow-list of content types is kept, the rest
    become `application/octet-stream`. 10 MB per file, 10 files per message.
12. **Chatwoot**: one ticket per conversation (`external_ref chatwoot:<acct>:<id>`);
    outgoing Chatwoot agent messages are recorded `silent` (Chatwoot already
    delivered them), private notes become internal notes. Outgoing messages for
    unknown conversations are ignored.
13. **Auto-close days and AI triage are per-workspace settings** (Settings →
    General), not env vars, so a hosted multi-workspace install can differ per tenant.
14. **SLA breach is flagged once per ticket** (`sla_breached_at`), reset when the
    priority changes. Notifications go to the assignee, or to owners/admins when
    unassigned.
15. **Webhooks**: delivered immediately via `waitUntil`, retried by the 5-minute
    cron with backoff 1m/5m/30m/2h/12h, then marked failed. https-only targets.
    Signature `sha256=HMAC(secret, "<timestamp>.<body>")`.
16. **PUBLIC_URL var** is used for links in mail sent outside a request (inbound
    mail, cron). Requests use their own origin.
17. **Demo bootstrap**: `scripts/seed-demo.mjs` performs setup over HTTP right after
    the first deploy (so the open setup page is claimed immediately) and seeds
    fake data through the real UI/API; `scripts/smoke.mjs` checks a deployment.
18. **Error pages**: `app.notFound`/`app.onError` render inside the layout for
    browsers, JSON for `/api` and `/integrations`, short text for htmx requests
    (shown as a toast by `app.js`).
19. **Dependency advisories** (Dependabot) were all in dev-only tooling (wrangler,
    miniflare, the vitest pool); the deployed Worker had none. Fixed before the
    public release: Wrangler updated, and `overrides` in package.json pin the
    patched `undici`, `sharp`, `ws` and `zod` the vitest pool's pre-release
    miniflare pulls in (forcing a newer miniflare breaks the pool).
20. **Password reset**: `/forgot` always answers the same way; links are
    one-time, 1 hour, stored hashed (`password_resets`), and a reset or a password
    change deletes every session of that user. Rate limited per IP and per email.
21. **Account lockout** is the per-account login bucket (10 failures / 15 min →
    429 for that account) rather than a permanent lock, so an attacker can't lock
    out a real user indefinitely. Login also rotates the session (old one deleted).
22. **Audit log viewer** (Settings → Audit log) is read-only and admin-only.
23. **Search**: message bodies use an FTS5 external-content index
    (`messages_fts`, triggers keep it in sync); every word becomes a quoted
    prefix term, ANDed, so user input can't use FTS syntax. Subject and
    requester still use escaped LIKE. Trade-off: `wrangler d1 export` can't
    export virtual tables (documented in self-hosting).
24. **CSAT** links open a form and only POST records a rating (mail scanners
    prefetch GET links). One survey per ticket; re-solving re-sends only if
    unanswered.
25. **Groups**: round robin rotates by user id (stable when members join) and
    only fills an empty assignee; explicit assignees always win. A workspace
    default group applies to new tickets from every channel.
26. **Rules engine** is intentionally small: AND-only conditions, actions
    merged into ONE `updateTicket` call made with `noRules`, so rules can't
    trigger themselves or each other. Rule failures are logged and never block
    ticket creation. Max 50 rules, 5 conditions/actions each.
27. **Merge across requesters** moves messages as internal notes: the target's
    requester must never see another customer's thread on the portal.
28. **Update rules are edge-triggered** (fire when a ticket starts matching).
29. **D1 query budget**: bulk actions ≤ 50 tickets, imports ≤ 200 tickets per
    file, deletes work on chunks of ids via `json_each`, so heavy requests stay
    inside the per-invocation query limit.
30. **Presence** (who is viewing/replying) lives on the WorkspaceHub sockets'
    serialized attachments; identity comes from Worker-set headers only.
31. **Two Wrangler configs**: `wrangler.jsonc` is the generic, id-free config
    that `npm run deploy` and the Deploy-to-Cloudflare button use (Wrangler
    provisions the D1 database and R2 bucket). The hosted demo uses the same
    config: Workers Builds deploys `main` on every push, passing its own
    `PUBLIC_URL` on the command line, so the demo is exactly what a self-hoster
    gets.
32. **Two-factor (TOTP)**: RFC 6238 with WebCrypto, ±1 step, each step usable
    once (`totp_last_step`), 10 hashed one-time recovery codes. A correct
    password only creates a 5-minute, 5-attempt login challenge (`fd_mfa`
    cookie + hashed row); password resets also go through it. No QR image (no
    extra dependency): the setup key and an `otpauth://` link are shown.
33. **Spam permissions**: any agent may delete a ticket as spam and block that
    exact address (everyday triage); blocking a whole domain is admin-only and
    refused for shared mail providers and the team's own domain.
34. **File responses** (downloads, image previews) mark themselves with an
    internal `X-FD-File` header; an outer middleware swaps in
    `default-src 'none'; sandbox` after the app-wide secureHeaders, which
    otherwise replaced it. Only PNG/JPEG/GIF/WebP are ever shown inline.
35. **Forwarded emails** are trusted as a teammate's forward only with an
    authenticated sender: envelope = header From, and the TOPMOST
    Authentication-Results header, added by our receiving server (authserv-id
    `TRUSTED_AUTHSERV_ID`, default `mx.cloudflare.net`), shows dmarc=pass for
    the From domain or dkim=pass signed by exactly that domain. Otherwise the
    mail is handled like any other inbound message (safe default if the
    server's id differs: forwards just aren't recognised).
36. **Help button** opens the web form in a popup, not an iframe: the form
    stays first-party (CSRF cookie works without SameSite=None) and the app
    keeps `frame-ancestors 'none'`. Only `widget.js` gets
    `Cross-Origin-Resource-Policy: cross-origin`.
37. **Live portal** uses htmx polling (15 s, 204 when unchanged, 286 +
    `HX-Reswap: none` to stop) instead of a customer WebSocket: no new
    auth surface on the Durable Object, and cost is bounded by open tabs.
38. **Branding** colour ships as `/w/<slug>/brand.css` (CSP forbids inline
    styles), text colour chosen by WCAG contrast; logos are PNG/JPEG/WebP only
    (sniffed by magic bytes; SVG refused because it can carry script).
39. **Chat notifications** use the Slack-compatible incoming-webhook format
    (`{"text"}`) so one setting covers Slack, Mattermost and Rocket.Chat;
    customer text is escaped and `@mentions`/Markdown links neutralised.
40. **SLA pause**: pending and on hold stop the *resolution* clock (the time
    waiting is added to the target when the ticket leaves that state); the
    first-response clock never pauses. Wall-clock time is added back, not
    business minutes, which is simpler and errs in the customer's favour only
    by the closed hours inside a wait. A priority change recomputes targets
    from creation as before.
- **Dependabot alerts (00:10 UTC 9 Dec)**: `npm audit --omit=dev` is clean; all
    alerts (undici, ws, zod, sharp) come from wrangler/miniflare/vitest-pool-workers,
    which run only on the developer's machine and in CI, never in the deployed
    Worker. The only fix offered is a downgrade of vitest-pool-workers, so it is
    left as is; bump wrangler when upstream ships patched transitive deps.
- **Collaborator role (00:30 UTC 9 Dec)**: enforced centrally by
    `collaboratorGuard` (src/lib/session.ts) as an allowlist of agent-app paths,
    so routes added later are closed to collaborators by default; the message
    route also rejects public replies, status changes, macro side effects and
    scheduling. Collaborators are members (they can be @mentioned and follow
    tickets) but `assignable()` keeps them out of assignee pickers, validation,
    round robin, rules and workload. Ticket-page controls they cannot use are
    hidden or disabled; some secondary forms (merge, links, CCs) still render
    and answer 403.
- **UI revamp (9 Dec)**: the accent stays orange ("ember", `#c2410c` light /
    `#f97316` dark) rather than switching to indigo: the product is called
    flaredesk, the logo is an orange bolt and it runs on Cloudflare, so orange
    is the identity, and almost every other helpdesk is blue or indigo. It is
    used sparingly (primary buttons, the current nav item, agent bubbles) on a
    neutral zinc scale; `#c2410c` gives 5.2:1 with white text. Links and focus
    rings stay blue so they remain distinguishable from the accent. Hover,
    soft and text variants are derived from `--accent` with `color-mix`, so a
    workspace's `brand.css` still only overrides `--accent`.
- **UI revamp, shell**: the sidebar shows queue sizes on every page. They are
    fetched by app.js from the new read-only `GET /tickets/counts` (the same
    `queueCounts` the list already used) instead of being queried on every
    page render. The drawer on phones is a link to `#sidebar` (`:target`), so
    it opens without JavaScript; app.js only upgrades it. Inter (OFL) and the
    Lucide icon paths (ISC) are bundled: the CSP allows nothing off-origin.
- **UI revamp, tests**: one assertion changed (`views.test.ts`: a saved view
    is now marked with a star icon instead of the "★" character). Markup other
    tests pin (`class="topbar"`, `bell-count`, the organization badge) was kept.
41. **Single sign-on (Google / Microsoft)** via the MIT package
    `@aswincloud/auth`, in broker mode (`AUTH_BROKER_URL` + `RELAY_SECRET`) or
    direct mode (the install's own OAuth apps). The policy, security first:
    - **SSO never creates agents.** A helpdesk's access is given by an admin's
      invite. Unknown emails get "ask an admin for an invite"; no row is written.
    - **Matching**: first by `(provider, provider_user_id)` across workspaces
      (`user_identities`, migration 0049); only when nothing is linked, by the
      lowercased email, and **only if the provider verified it**, after which
      the identity is linked. An unverified email (e.g. Microsoft without the
      `xms_edov` claim, whose `mail` field any tenant admin can set) never
      matches or links by email; an identity already linked still signs in. A
      person linked in one workspace is not also matched by email in another
      (the spec's "first …, else …"); they link there from the account page.
      If the broker omits the provider id, the verified email is the key
      (`email:<address>`); an unverified relay without an id is refused.
    - **Several workspaces** match → a picker. The candidates are in a signed,
      5-minute, HttpOnly cookie; the CSRF-protected POST can only choose from
      it, and membership is checked again on the way in.
    - **Same gates as passwords**: only current members (removal deletes the
      member's identities too), collaborators allowed, TOTP users go through
      the existing `/login/2fa` challenge, and the session is rotated.
    - **Invites** can be accepted with SSO only when the provider's *verified*
      email equals the invited address. The new agent's name is the email's
      local part (invites carry no name) and the password hash is
      `sso-only$<random>`, which `verifyPassword` never accepts; "Forgot your
      password?" sets a real one.
    - **Linking** from the account page needs a recent sign-in: a session under
      15 minutes old (made by password, Google or Microsoft) is enough, like
      GitHub's sudo mode; an older one needs the current password, or the agent
      signs in again. So a session cookie stolen later can't add a lasting way
      in. One account per provider: a second link for the same provider is
      refused ("unlink it first"). The intent
      is bound to the session id that started it, links only to that agent,
      is refused if the identity belongs to another agent in the workspace,
      and mails the agent a notice. The identity's email may differ from the
      account's (it is keyed by the provider id, and the agent just proved who
      they are), and may be unverified for the same reason.
    - **Unlinking the last sign-in method is refused** (not just warned about)
      when the agent has no usable password: they'd be locked out with only a
      reset email to get back, which they may not know about.
    - **Flow state** is our own signed cookie (`fd_sso`, 10 min, HttpOnly,
      Secure, SameSite=Lax) holding the nonce, provider and intent. Its key is
      `SSO_STATE_SECRET` if set, else HMAC-derived from `RELAY_SECRET` or the
      client secrets with a fixed label, so self-hosters need no extra secret.
      In direct mode the package's own signed state cookie (`fd_sso_state`)
      covers CSRF on the provider round trip.
    - **Relays** live 120 s and the broker doesn't burn them, so each accepted
      nonce is recorded in `sso_used_nonces` (install-wide, cleaned by cron)
      and a second use is refused; the nonce must equal the cookie's and the
      relay's provider the path's.
    - **URLs**: the callback is built from `PUBLIC_URL` only; SSO is off without
      it. After the callback we only ever redirect to fixed local paths.
    - **Providers shown in broker mode**: always Google and Microsoft, rather
      than asking the broker's provider list on every login page: no network
      call or cache to keep, and a provider the broker lacks still ends in a
      clear error on the login page.
    - **Audit**: `sso.login`, `sso.link`, `sso.unlink`, `sso.invite`,
      `sso.login_denied`, `sso.link_denied`, `sso.link_failed` and
      `sso.invite_denied` go to the workspace's audit log (provider and email,
      never tokens). Denials before any workspace is known (unknown or
      unverified email, bad or replayed relay) are logged to the Worker log
      with the email's domain only.
    - No SSO-only enforcement per workspace yet; passwords keep working.
42. **Portal sign-in with Google / Microsoft** (`GET /w/<slug>/portal/sso/<provider>`).
    The owner's rule: a customer must not see all tickets by signing in, only
    create or view their own. So it is not a login at all, it is another way to
    get the magic link:
    - **Why it is safe**: clicking the emailed link proves the customer owns the
      address. A provider-*verified* email proves the same, so it gets the same
      result: `createPortalToken(ws, contactId)` (contact-scoped, not
      ticket-scoped, same 30-day TTL) and a 303 to `/p/<token>`. Everything the
      portal already enforces (own tickets only, public messages only, blocked
      senders can't write) applies unchanged.
    - **Verified email only.** Customers have no linked identities, so the email
      is the only key; an unverified one (Microsoft without `xms_edov`) is
      refused with a pointer to the email link, and nothing is written.
    - **Workspace from the signed intent only**: the start puts
      `{ k: 'portal', w: <workspace_id> }` in the existing signed flow cookie;
      the callback never reads a workspace from the query, body or Host. Same
      callback URL as agent SSO, so broker and direct-mode registrations are
      unchanged; the flow intent decides what the callback does.
    - **No agent access**: no session, user, membership or `user_identities`
      row is created, and an existing agent session is left alone. An agent's
      own address used here only yields the customer view of that address.
    - **New addresses** become contacts the way the web form makes them
      (`upsertContact`, organization by domain), so a first-time customer lands
      on an empty portal and can open a request; those requests are marked
      `requester_verified` like any request from a full portal link.
    - **Blocked senders** (address or domain) are refused before any contact or
      token is created, with the portal's "… not being accepted" wording. Unlike
      the web form we don't fake success: the person has just proven the
      address, so there is nobody to mislead but them.
    - **Links, not forms**: the buttons are GET links, so the off-site redirect
      is an ordinary navigation (no CSP `form-action` workaround). Starts share
      the per-IP SSO rate limit.
    - **Audit**: `portal.sso_login` (provider, email domain, "new contact"; the
      contact is the actor id) and `portal.sso_denied` in the workspace's log,
      never tokens. Failures before a workspace is known (bad or missing flow
      cookie) go to the agent login page and the Worker log, as before.
43. **Ticket links for Chatwoot customers** (`portal_link` in the Chatwoot simple
    JSON). Chat customers (WhatsApp, Instagram) often have no email, so the
    emailed portal link can't reach them; the bot hands them a link instead.
    - **Ticket-scoped only**, like the web form's on-screen link (#10): whoever
      holds the conversation has not proven any email address, so the link must
      not open the contact's other tickets or new requests. The endpoint never
      returns a contact-scoped token.
    - **A fresh token per call**, built on `PUBLIC_URL` (`publicOrigin`). Old
      ones keep working until their 30 days are up; revoking them would break a
      link the customer already has for no gain, since every link opens the
      same one ticket.
    - **Link-only calls** (`portal_link`, no `body`) never append an empty
      message and never create a ticket: `exists` + link, or `ignored`. A bot
      asking "send me the link" must not open tickets as a side effect.
    - `priority` applies on create only; an unknown value is ignored rather
      than refused, so a bot typo never loses the hand-off.
    - **Portal pages are not indexed**: `X-Robots-Tag: noindex, nofollow` and
      `private, no-store` on `/p/` and `/w/<slug>/portal`, plus a robots meta
      tag, because chat links get forwarded and pasted.
    - **Replies go back to Chatwoot as private notes**, with an optional
      per-workspace API token. Private, so Chatwoot never repeats the
      customer's own words to them. Sent with `waitUntil`, 5 s timeout, no
      redirects, egress rules of webhooks; failures are logged without the
      token. Only the portal reply route sends, so messages imported from
      Chatwoot can't loop back. The token is stored as is (it must be sent),
      is write-only in the UI and never logged; ids in the ref must be digits,
      since they come from caller JSON and land in the URL path.
