# flaredesk website brief

Build the public website for flaredesk, the open-source helpdesk that runs
entirely on Cloudflare Workers. Think of the clarity and polish of
cloudflare.com, linear.app or plain.com: a confident hero, real product
screenshots, crisp sections, fast and accessible. It is the project's front door
for developers and small support teams deciding whether to try it.

## Where it lives

- Source: `site/` in this repository (branch `site`). Nothing outside `site/`
  changes, except one link in the root README ("Website: …").
- Served by its own Worker **`flaredesk-site`** with static assets only
  (`site/wrangler.jsonc`, `assets.directory`, no Worker script needed or a tiny
  one), on the custom domain **`flaredesk.aswincloud.com`** (`"routes": [{
  "pattern": "flaredesk.aswincloud.com", "custom_domain": true }]`). The zone
  exists in the account and the hostname is unused.
- The flaredesk app itself (the live demo) is at
  https://flaredesk.aswincloud.workers.dev; sign-in there is by invitation for
  now, so do not promise a public log-in. The repository is
  https://github.com/Aswincloud/flaredesk, the Deploy button URL is
  `https://deploy.workers.cloudflare.com/?url=https://github.com/Aswincloud/flaredesk`.

## Honesty rules (strict)

- Every claim must be true of the code in this repository today: check README.md
  and docs/ (user-guide, architecture, api, self-hosting, security-review,
  decisions). No invented customers, logos, testimonials, ratings, user counts,
  benchmarks or uptime figures. No "trusted by". No pricing for a hosted plan
  (there isn't one yet); you may say a hosted version may come later only as
  "planned", or leave it out.
- Name other products only factually (e.g. "works alongside Chatwoot", which
  has a documented integration).
- Single sign-on (Google/Microsoft) is being added on another branch right now;
  you may list it as "coming soon", not as available.

## Content (suggested, improve freely)

1. Hero: what it is in one line ("The open-source helpdesk that runs entirely
   on Cloudflare" or better), one sentence of why (no servers, free-tier
   friendly, AGPL), primary CTA Deploy to Cloudflare, secondary GitHub,
   tertiary the live demo / screenshots. A large real screenshot
   (docs/screenshots/after, copy what you use into `site/public/img`, resize
   with the Playwright/Chrome tools if useful; light and dark variants via
   `<picture>` + prefers-color-scheme).
2. Product tour: the ticket list, ticket view, reports, customer portal / web
   form, knowledge base: screenshot + 2-3 lines each.
3. Feature grid grouped by job: channels in (email, web form, API, Chatwoot),
   working tickets (assignments, macros, saved views, bulk, collision
   detection…), SLAs & automation (SLA policies, rules, round robin, auto-close),
   customers (portal, CSAT, knowledge base, widget), insight (reports, CSV),
   security (2FA, audit log, roles, workspace isolation, security review).
4. How it works / architecture: one Worker, D1, R2, Durable Object, Email
   Workers, Cron — a simple, well-drawn inline SVG diagram (theme-aware).
5. Self-host in minutes: the Deploy button flow and the two commands from the
   README; what it costs (free tier limits from README "Limits worth knowing").
6. Open source: AGPL-3.0 explained in one paragraph, contributing, security
   policy link.
7. FAQ (5-8 real questions answered from the docs).
8. Footer: GitHub, docs (link to the docs on GitHub), security, licence,
   "Built on Cloudflare Workers".

## Design & tech

- Static HTML/CSS (hand-written; tiny optional JS only for progressive
  enhancement). No framework, no build step, no external requests at all (self-
  host fonts/icons; reuse Inter woff2 and Lucide icons from `public/static` and
  `src/views/icons-data.ts` of the app). Match the app's visual identity (ember
  orange accent, Inter, the token style in `public/static/app.css`) so site and
  product feel like one brand.
- Light and dark (prefers-color-scheme), responsive 360px → 1600px, no
  horizontal scroll, WCAG AA contrast, semantic landmarks, alt text,
  keyboard-friendly, reduced-motion respected.
- Fast: aim for a tiny page; compressed WebP/AVIF screenshots with width/height
  set; `loading="lazy"` below the fold.
- SEO: title, description, canonical, Open Graph/Twitter card with an OG image
  you generate (1200×630), favicon (reuse the app's), robots.txt, sitemap.xml.
- Security headers via `site/public/_headers` (CSP 'self', frame-ancestors
  none, nosniff, referrer-policy, HSTS).

## Process

1. Look at the app screenshots (Read the PNGs) and the README first.
2. Build, then screenshot the site yourself at 390px and 1440px in light and
   dark (Playwright + Chrome are installed: ~/.cache/ms-playwright,
   /usr/bin/google-chrome; serve locally with `npx wrangler dev` in `site/` or
   any static server) and iterate until it genuinely looks like a top-tier
   product site. Keep the screenshots in `site/screenshots/`.
3. Deploy ONLY this Worker: `cd site && npx wrangler deploy` (it creates the
   custom domain). Verify https://flaredesk.aswincloud.com loads (DNS can take a
   minute), check headers and that every link works.
4. Commit in small steps on branch `site` and push it (`git push -u origin
   site`); open a PR to main with `gh pr create` (body ends with
   "🤖 Generated with [Claude Code](https://claude.com/claude-code)", commits end
   with "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"). Do not merge.
5. Append `SITE-DONE` as the last line of this file when finished.

## Hard rules

- Work only in /home/aswin/projects/flaredesk-site. Never touch
  /home/aswin/projects/flaredesk (another session is working there), other
  repos, or any Cloudflare resource other than the `flaredesk-site` Worker and
  its `flaredesk.aswincloud.com` custom domain. Never delete anything in
  Cloudflare. Never push to main, never force-push.

## Progress

- [x] Assets from the app: WebP screenshots, Inter, Lucide sprite, favicon (`tools/build-assets.py`)
- [x] Page: hero, tour, features, architecture diagram, self-host, open source, FAQ, footer
- [x] Light/dark, 360–1600px with no overflow, CSP-clean (checked by `tools/shots.mjs`)
- [x] SEO: meta, OG image, robots.txt, sitemap.xml, 404 page, `_headers`
- [x] Screenshots in `site/screenshots/` (390 and 1440, light and dark)
- [x] Deploy `flaredesk-site`; custom domain, headers and links verified (`tools/check-live.py`)
- [x] README website link, PR to main (not merged)

SITE-DONE
