# Contributing to flaredesk

Thanks for helping! flaredesk aims to stay small, readable and Cloudflare-native.

## Development

```sh
npm install
npm run db:migrate:local
npm run dev          # http://localhost:8787
npm test             # vitest with real D1/R2/DO via @cloudflare/vitest-pool-workers
npm run typecheck
```

## Ground rules

- **Stack is fixed**: Hono + JSX + htmx, D1, R2, one Durable Object. No SPA, no CSS
  build step, no new services unless strictly needed and small.
- **Tenant isolation**: every query goes through `scoped()` in `src/lib/db.ts`. Add a
  test whenever you add a route that reads tenant data.
- **Never accept HTML from users**: store text, render with `textToHtml`.
- **Schema changes** are new files in `migrations/` (`NNNN_description.sql`), never
  edits to old ones. New columns must be nullable or have defaults.
- Every feature or fix comes with a test. Keep `npm test` and `npm run typecheck`
  green.
- Comments explain *why*, not *what*.

## Pull requests

- Small, focused commits with an imperative summary line.
- Describe user-visible changes and any migration in the PR body.
- By contributing you agree your work is licensed under AGPL-3.0-only.

## Reporting security issues

Please don't open public issues for vulnerabilities — see [SECURITY.md](SECURITY.md).
