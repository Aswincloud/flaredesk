import { hmacSha256Hex } from './crypto';
import { newId, now, type Scoped } from './db';
import type { Deps } from './context';

export const WEBHOOK_EVENTS = ['ticket.created', 'ticket.updated', 'message.created', 'csat.rated', 'ticket.deleted', 'sla.breached'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

// Delay before attempt n+1 after n failures. After the last one we give up.
export const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 12 * 3600_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event: string;
  payload: string;
  attempts: number;
  url: string;
  secret: string;
}

// Hostnames that resolve to the machine itself or an internal network. Workers
// can't reach RFC 1918 space on Cloudflare, but self-hosted runtimes (workerd,
// wrangler dev) can, so outgoing requests must never be aimed at them.
const INTERNAL_HOST = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|localdomain)$/i;

function privateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, incl. cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** True for hosts an outgoing request must not target (loopback, private, link-local, metadata). */
export function internalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host || INTERNAL_HOST.test(host) || (!host.includes('.') && !host.startsWith('['))) return true;
  // The URL parser normalises decimal/hex/octal IPv4 forms to dotted quads.
  if (privateIPv4(host)) return true;
  if (host.startsWith('[')) {
    const v6 = host.slice(1, -1);
    // Public IPv6 literals are rare for webhook receivers; allow only global unicast
    // that isn't an IPv4-mapped/translated address.
    if (v6 === '::' || v6 === '::1' || v6.includes('.') || v6.startsWith('::ffff:') || v6.startsWith('64:ff9b:')) return true;
    if (/^(fc|fd|fe[89ab])/i.test(v6) || /^ff/i.test(v6)) return true;
  }
  return false;
}

export function validWebhookUrl(url: string): boolean {
  try {
    const u = new URL(url);
    // https only: secrets and ticket data must not travel in clear text.
    return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password && !internalHost(u.hostname);
  } catch {
    return false;
  }
}

/** Records a pending delivery for every subscribed webhook and tries it right away. */
export async function emitWebhook(deps: Deps, ws: Scoped, event: WebhookEvent, data: unknown): Promise<void> {
  const hooks = await ws.all<{ id: string; events: string }>('SELECT id, events FROM webhooks WHERE workspace_id = ?1 AND active = 1');
  const targets = hooks.filter((h) => h.events.split(',').map((e) => e.trim()).includes(event));
  if (!targets.length) return;
  const t = now();
  const ids: string[] = [];
  const stmts = targets.map((h) => {
    const id = newId();
    ids.push(id);
    const payload = JSON.stringify({ id, event, created_at: new Date(t).toISOString(), workspace_id: ws.workspaceId, data });
    return ws.prepare(
      `INSERT INTO webhook_deliveries (workspace_id, id, webhook_id, event, payload, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6, ?6)`,
      id,
      h.id,
      event,
      payload,
      t,
    );
  });
  await ws.batch(stmts);
  deps.waitUntil(Promise.all(ids.map((id) => attemptDelivery(ws, id))));
}

export async function signPayload(secret: string, timestamp: string, body: string): Promise<string> {
  return 'sha256=' + (await hmacSha256Hex(secret, `${timestamp}.${body}`));
}

/** One delivery attempt; on failure schedules the next one with backoff. */
export async function attemptDelivery(ws: Scoped, deliveryId: string): Promise<'success' | 'pending' | 'failed' | 'skipped'> {
  const d = await ws.first<DeliveryRow>(
    `SELECT d.id, d.webhook_id, d.event, d.payload, d.attempts, w.url, w.secret
     FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id AND w.workspace_id = d.workspace_id
     WHERE d.workspace_id = ?1 AND d.id = ?2 AND d.status = 'pending'`,
    deliveryId,
  );
  if (!d) return 'skipped';
  const attempts = d.attempts + 1;
  const ts = Math.floor(now() / 1000).toString();
  let code: number | null = null;
  let error: string | null = null;
  try {
    // Re-check at send time: rows saved before this rule existed (or imported)
    // must not reach internal addresses either.
    if (!validWebhookUrl(d.url)) throw new Error('URL not allowed (must be public https)');
    const res = await fetch(d.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'flaredesk-webhooks/0.1',
        'X-Flaredesk-Event': d.event,
        'X-Flaredesk-Delivery': d.id,
        'X-Flaredesk-Timestamp': ts,
        'X-Flaredesk-Signature': await signPayload(d.secret, ts, d.payload),
      },
      body: d.payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    code = res.status;
    // Drain the body so the connection is released.
    await res.body?.cancel();
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const status = !error ? 'success' : attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
  const next = status === 'pending' ? now() + BACKOFF_MS[attempts - 1]! : null;
  await ws.run(
    `UPDATE webhook_deliveries SET status = ?2, attempts = ?3, response_code = ?4, error = ?5, next_attempt_at = ?6, updated_at = ?7
     WHERE workspace_id = ?1 AND id = ?8`,
    status,
    attempts,
    code,
    error,
    next,
    now(),
    d.id,
  );
  return status;
}

/** Cron: retry deliveries whose backoff has elapsed. */
export async function retryDueDeliveries(ws: Scoped, limit = 50): Promise<number> {
  const due = await ws.all<{ id: string }>(
    `SELECT id FROM webhook_deliveries WHERE workspace_id = ?1 AND status = 'pending' AND next_attempt_at <= ?2
     ORDER BY next_attempt_at LIMIT ?3`,
    now(),
    limit,
  );
  for (const d of due) await attemptDelivery(ws, d.id);
  return due.length;
}
