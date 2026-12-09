# Self-hosting flaredesk

flaredesk is one Cloudflare Worker plus a D1 database, an R2 bucket and a Durable
Object class. Everything fits the Workers free tier for a small team.

## 1. Prerequisites

- A Cloudflare account (free plan is fine).
- Node.js 20+ and npm.
- For inbound email: a domain on Cloudflare with **Email Routing** enabled.

## 2. Create the resources

```sh
git clone https://github.com/Aswincloud/flaredesk.git
cd flaredesk
npm install
npx wrangler login                      # or export CLOUDFLARE_API_TOKEN

npx wrangler d1 create flaredesk-db     # note the database_id it prints
npx wrangler r2 bucket create flaredesk-files
```

Edit `wrangler.jsonc`:

```jsonc
"name": "flaredesk",
"d1_databases": [{ "binding": "DB", "database_name": "flaredesk-db",
                   "database_id": "<from d1 create>", "migrations_dir": "migrations" }],
"r2_buckets": [{ "binding": "FILES", "bucket_name": "flaredesk-files" }],
"vars": {
  "EMAIL_DRIVER": "log",
  "EMAIL_FROM": "support@yourdomain.com",
  "INBOUND_DOMAIN": "yourdomain.com",
  "PUBLIC_URL": "https://flaredesk.<your-subdomain>.workers.dev"
}
```

## 3. Migrate and deploy

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
```

Open the printed URL **immediately** and complete the setup screen: until the
first workspace exists, anyone who reaches the URL can claim it.

## 4. Inbound email (Email Routing)

1. Cloudflare dashboard → your domain → **Email** → **Email Routing** → enable it
   (Cloudflare adds the MX and SPF records).
2. **Routing rules** → *Create address* (e.g. `support@yourdomain.com`) or use the
   **catch-all** → action **Send to a Worker** → pick your flaredesk Worker.
   The catch-all is recommended so plus-addresses (`support+123@…`) also arrive.
3. In flaredesk, **Settings → Email & channels**, set the inbound address to the
   address you routed (e.g. `support@yourdomain.com`). Without a custom address a
   workspace receives mail at `<slug>@INBOUND_DOMAIN`.

Need several addresses (e.g. `billing@` and `support@`)? Add them under **Settings
→ Email & channels → More addresses**, optionally routing each to a group, and
point each one at the Worker in Email Routing.

How mail is matched to a workspace: the envelope recipient is compared to each
workspace's inbound address (with any `+tag` removed); otherwise, if the domain is
`INBOUND_DOMAIN`, the local part is taken as the workspace slug.

How a reply finds its ticket: `In-Reply-To`/`References` headers first; then a
plus-address (`support+123@`) or `[#123]` in the subject, but only when the sender
is that ticket's requester. Auto-replies and bounces never trigger auto-acks.

## 5. Outbound email

| Driver | Setup |
| --- | --- |
| `log` (default) | Nothing is sent; every message appears in **Settings → Outbox**. Good for trials. |
| `resend` | `EMAIL_DRIVER=resend`, `npx wrangler secret put RESEND_API_KEY`, and a verified sender domain at Resend. |
| `cloudflare` | `EMAIL_DRIVER=cloudflare` and `"send_email": [{ "name": "EMAIL" }]` in `wrangler.jsonc`. Cloudflare Email Sending must be enabled for the sender domain. |

Set `EMAIL_FROM` (or the workspace From address) to an address on a domain you
have authenticated (SPF/DKIM), otherwise mail will land in spam.

## 6. Optional: AI triage

Add `"ai": { "binding": "AI" }` to `wrangler.jsonc`, redeploy, and enable
**AI triage** in Settings → General. New tickets get an internal note with a
suggested priority, tags and a one-line summary. Without the binding the step is
skipped silently.

## 7. Upgrades

```sh
git pull
npm install
npx wrangler d1 migrations apply DB --remote   # applies only new migrations
npx wrangler deploy
```

Migrations are forward-only SQL files in `migrations/`; they are written to be
applied before the new code is deployed (new columns are nullable or defaulted).

## 8. Backups

flaredesk writes a JSON export of every workspace to your R2 bucket once a day
(`backups/<workspace id>/<date>.json`, newest 7 kept). Admins can download them
or make one on demand under **Settings → Import & export**, and import them into
any install. For the database itself:

```sh
npx wrangler d1 export flaredesk-db --remote --output backup.sql
```

Note: `wrangler d1 export` cannot export virtual tables, and the search index
`messages_fts` is one. Export everything else with
`--table` for each regular table, or (simplest) rely on Time Travel below. After
importing into a fresh database, rebuild the index with
`INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');`.

D1 also has Time Travel (point-in-time restore for 30 days on paid plans, 7 on
free): `npx wrangler d1 time-travel restore flaredesk-db --timestamp <unix>`.
Attachments live in R2; copy them with any S3-compatible tool if you need an
off-Cloudflare copy.

## 9. Security checklist

- Complete setup right after the first deploy.
- Keep secrets in `wrangler secret`, never in `wrangler.jsonc`.
- Use `https` webhook URLs (enforced) and verify signatures (see `docs/api.md`).
- Rotate API keys from Settings → API keys if one leaks.
- With SSO, keep the client secrets / `RELAY_SECRET` in `wrangler secret`, and
  for Microsoft add the `email` and `xms_edov` optional claims (section 10).

## 10. Optional: Single sign-on (Google / Microsoft)

Agents can sign in with Google or Microsoft as well as with a password. Access
stays invite-only: SSO signs people in as agents that already exist (or accepts
an invite), it never creates accounts on its own. See the README's
*Single sign-on* section for the policy and decision 41 in
[decisions.md](decisions.md) for the reasoning.

On your own install you normally use **direct mode**: you register an OAuth app
with each provider you want, and flaredesk talks to them itself. (Broker mode,
`AUTH_BROKER_URL` + `RELAY_SECRET`, is for installs that are registered with a
central OAuth broker, such as the hosted demo.)

First make sure `PUBLIC_URL` is set in `wrangler.jsonc` (e.g.
`https://help.example.com`, no trailing slash). SSO stays off without it: the
redirect URI is built from it, never from the request's Host header. The
redirect URI for a provider is always

```
https://<host>/auth/sso/<provider>/callback      # <provider> = google or microsoft
```

### Google

1. Open the [Google Cloud console](https://console.cloud.google.com/), pick or
   create a project, and go to **APIs & Services → OAuth consent screen**
   (**Google Auth Platform** in newer consoles).
2. Choose the audience: **Internal** if only your Google Workspace organization
   should be able to use it, otherwise **External**. Fill in the app name and
   support email. The only scopes needed are `openid`, `email` and `profile`
   (non-sensitive, so no Google review is required). For **External**, publish
   the app (status *In production*); while it is in *Testing*, only listed test
   users can sign in.
3. Go to **Credentials → Create credentials → OAuth client ID**, type **Web
   application**. Under **Authorized redirect URIs** add
   `https://<host>/auth/sso/google/callback`.
4. Copy the client id and secret into flaredesk:

   ```sh
   # wrangler.jsonc → "vars": { "GOOGLE_CLIENT_ID": "1234-abc.apps.googleusercontent.com", … }
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```

Google reports `email_verified` for every account; flaredesk only matches an
account by email when it is `true`.

### Microsoft (Entra ID)

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/) go to
   **Identity → Applications → App registrations → New registration**.
2. **Supported account types** decides who can sign in, and goes with
   `MICROSOFT_TENANT_ID`:

   | Account types | `MICROSOFT_TENANT_ID` |
   | --- | --- |
   | Accounts in this organizational directory only (single tenant) | your **Directory (tenant) ID** or domain, e.g. `contoso.onmicrosoft.com` (recommended for a company helpdesk) |
   | Accounts in any organizational directory (multitenant) | `organizations` |
   | Any organizational directory and personal Microsoft accounts | `common` (the default) |

3. **Redirect URI**: platform **Web**, `https://<host>/auth/sso/microsoft/callback`.
4. **Certificates & secrets → New client secret**. Copy the secret's **Value**
   (not its ID) right away; note the expiry date and rotate it before then.
5. **Token configuration → Add optional claim → ID**, tick **`email`** and
   **`xms_edov`**, and accept the prompt to add the Microsoft Graph `email`
   permission. **This step is required for email matching.** Microsoft's
   `mail` field is free text that any tenant admin can set to anyone's
   address; flaredesk trusts a Microsoft email only when the ID token carries
   `xms_edov` = true (the tenant has proved it owns the email's domain). Without
   these claims every Microsoft sign-in counts as *unverified*: it can't be
   matched to an agent or accept an invite, but an agent can still link that
   Microsoft account from **Account** after signing in with their password.
6. **API permissions**: the default Microsoft Graph **User.Read** (delegated) is
   all that is needed, plus `openid`, `email`, `profile`.
7. Configure flaredesk:

   ```sh
   # wrangler.jsonc → "vars": { "MICROSOFT_CLIENT_ID": "<Application (client) ID>", "MICROSOFT_TENANT_ID": "<tenant id or common>", … }
   npx wrangler secret put MICROSOFT_CLIENT_SECRET
   ```

### Then

Deploy (`npx wrangler deploy`; migration `0049_sso.sql` adds the tables). The
login page now shows a button per configured provider. Agents who already have
an account can click it straight away if the provider vouches for the same email
address; others link their account under **Account → Sign in with Google or
Microsoft**. New teammates use the invite link as before and can accept it with
SSO, as long as they sign in with the invited address.

The same OAuth apps (or broker registration) also cover **Continue with
Google / Microsoft on the customer portal** (`/w/<slug>/portal`): it uses the
same callback URL, so there is no extra redirect URI to register. With
Microsoft, customers are only let in with a verified email, so the `email` and
`xms_edov` optional claims matter here too, and a `MICROSOFT_TENANT_ID`
restricted to your own organization keeps outside customers to Google or the
emailed link.

Optional: `SSO_STATE_SECRET` (32+ random characters, `openssl rand -base64 32`)
keys the short-lived signed cookies used during sign-in. Without it the key is
derived from the client secrets, so rotating a client secret only cancels
sign-ins that are in progress at that moment.

For local development put the same variables plus
`PUBLIC_URL=http://localhost:8787` in `.dev.vars`, and register
`http://localhost:8787/auth/sso/<provider>/callback` as an extra redirect URI
(Google and Entra both allow plain http for localhost).
