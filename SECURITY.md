# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately via GitHub's **Report a vulnerability**
(Security → Advisories) on this repository. Do not open a public issue.

Include the affected version/commit, steps to reproduce and the impact. We aim to
acknowledge reports within 3 working days and to ship a fix or mitigation as soon
as practical, crediting you unless you prefer otherwise.

## Supported versions

Only the latest release on `main` receives security fixes.

## Security model (summary)

- Workspaces are isolated by `workspace_id` on every query (`src/lib/db.ts`).
- Passwords: PBKDF2-SHA256, 100,000 iterations, per-user salt.
- Optional TOTP two-factor for agents (one-time recovery codes, replay-safe);
  password resets still require the second factor.
- Sessions, API keys, invite and portal tokens are random and stored only as
  SHA-256 hashes.
- Cookies are `HttpOnly`, `Secure`, `SameSite=Lax`; every form POST is protected by
  a double-submit CSRF token plus an `Origin` check.
- Strict Content-Security-Policy (`script-src 'self'`, `frame-ancestors 'none'`).
- User content is stored as text and HTML-escaped on render; inbound HTML mail is
  flattened to text.
- Attachments are served as downloads (`Content-Disposition: attachment`,
  `nosniff`, `CSP: sandbox`) with an allow-list of content types.
- Login, web form and portal link requests are rate-limited.
- Outgoing webhooks and chat notifications are HMAC-SHA256 signed (webhooks),
  restricted to public `https` URLs (loopback, private, link-local/metadata and
  internal hostnames are refused when saved and again when sent) and never
  follow redirects.
- Inbound email: `From:` is not trusted for anything beyond posting a message.
  Adding CCs, speaking as a teammate, opening tickets for a forwarded customer
  and clearing the web form's "unverified sender" note all require an
  authenticated sender (envelope match plus DMARC/DKIM pass from our MX).
- Mail carrying credentials (password reset, portal sign-in) is hidden from
  other admins in the outbox and redacted in the stored copy once delivered.
- Collaborators (read + internal notes) are held to a route allowlist checked
  against the decoded, routed path.
- Signed-in and portal pages are sent with `Cache-Control: private, no-store`;
  the live WebSocket refuses cross-origin handshakes.
