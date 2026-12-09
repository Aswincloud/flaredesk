import { now } from './db';

// Fixed-window counter in D1. Not perfectly precise under concurrency, but
// good enough to blunt password guessing and form spam without extra services.
// Rows are keyed by (workspace_id, key); install-wide limits use workspace ''.
export async function rateLimit(
  db: D1Database,
  workspaceId: string,
  key: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  const t = now();
  const windowStart = t - (t % windowMs);
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (workspace_id, key, window_start, count) VALUES (?1, ?2, ?3, 1)
       ON CONFLICT (workspace_id, key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    )
    .bind(workspaceId, key, windowStart)
    .first<{ count: number }>();
  return (row?.count ?? 0) <= limit;
}

/**
 * Address to key per-IP limits on. Cloudflare sets CF-Connecting-IP itself.
 * Behind a self-hosted proxy only the LAST X-Forwarded-For entry was written
 * by that proxy; the entries before it come from the client, so keying on the
 * first one would let anyone rotate a made-up value and never hit a limit.
 */
export function clientIp(req: Request): string {
  const ip = req.headers.get('CF-Connecting-IP') ?? req.headers.get('X-Forwarded-For')?.split(',').pop()?.trim();
  return (ip || 'unknown').slice(0, 64);
}
