# flaredesk website

The public site at <https://flaredesk.aswincloud.com>: static HTML/CSS in
`public/`, served by the `flaredesk-site` Worker (assets only, no script).

- Every push to `main` that changes `site/**` redeploys it (Workers Builds,
  `npx wrangler deploy -c site/wrangler.jsonc`); app changes don't touch it,
  and site changes don't redeploy the app.
- Manually: `npx wrangler deploy -c site/wrangler.jsonc` from the repo root.
- `tools/` has the helpers used to build assets and check the page
  (screenshots at 390/1440 px in light and dark, live link and header checks).
- Content rule: every claim must be true of the code in this repository; no
  invented customers, numbers or quotes. `BRIEF.md` is the original design brief.
