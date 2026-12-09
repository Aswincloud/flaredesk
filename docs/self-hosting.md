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
