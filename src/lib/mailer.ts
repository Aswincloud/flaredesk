import type { Env } from '../env';
import { newId, now, type Scoped } from './db';
import { textToHtml } from './text';

/**
 * HTML alternative for every outgoing mail, generated from the plain text
 * (escaped and linkified, like message bodies) so nothing user-supplied is
 * ever sent as markup. Inline styles only: mail clients ignore <style>.
 */
export function emailHtml(text: string): string {
  // Quoted "--" footer lines get a muted style.
  const [main, ...footer] = text.split(/\n--\n/);
  const foot = footer.length
    ? `<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:13px">${textToHtml(footer.join('\n--\n').trim())}</p>`
    : '';
  return (
    '<!doctype html><html><body style="margin:0;padding:0;background:#f6f7f9">' +
    '<div style="max-width:600px;margin:0 auto;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#1b1f24">' +
    `<div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:20px 24px">${textToHtml((main ?? '').trim())}${foot}</div>` +
    '</div></body></html>'
  );
}

// Outbound email behind one interface. Every message is recorded in `outbox`
// whatever the driver, so admins can always see what was (or would have been)
// sent. `log` never leaves the Worker and is what the demo uses.

export interface OutboundMail {
  to: string;
  from: string;
  subject: string;
  text: string;
  ticketId?: string | null;
  headers?: Record<string, string>;
  replyTo?: string;
  /**
   * Carries a credential (password-reset or sign-in link). Admins can read the
   * outbox, so such mail must not let one teammate take over another's account.
   */
  sensitive?: boolean;
}

// Stored-copy marker only; never sent.
export const SENSITIVE_HEADER = 'X-Flaredesk-Sensitive';

export function redactLinks(text: string): string {
  return text.replace(/https?:\/\/\S+/g, '[link removed from the stored copy]');
}

/** Body as an admin may see it in the outbox: credentials only for their own mail. */
export function outboxBodyFor(row: { body_text: string; headers: string | null; to_addr: string }, viewerEmail: string): string {
  let sensitive = false;
  try {
    sensitive = !!row.headers && (JSON.parse(row.headers) as Record<string, string>)[SENSITIVE_HEADER] === '1';
  } catch {
    // malformed headers: treat as ordinary mail
  }
  return sensitive && row.to_addr.toLowerCase() !== viewerEmail.toLowerCase() ? redactLinks(row.body_text) : row.body_text;
}

export type DriverName = 'log' | 'resend' | 'cloudflare';

export function driverName(env: Env): DriverName {
  const d = (env.EMAIL_DRIVER ?? 'log').toLowerCase();
  return d === 'resend' || d === 'cloudflare' ? d : 'log';
}

export async function sendMail(env: Env, ws: Scoped, mail: OutboundMail): Promise<{ status: string; error?: string }> {
  const driver = driverName(env);
  const headers: Record<string, string> = { ...(mail.headers ?? {}) };
  if (mail.replyTo) headers['Reply-To'] = mail.replyTo;
  let status = 'logged';
  let error: string | undefined;
  try {
    if (driver === 'resend') {
      await sendResend(env, mail, headers);
      status = 'sent';
    } else if (driver === 'cloudflare') {
      await sendCloudflare(env, mail, headers);
      status = 'sent';
    }
  } catch (e) {
    status = 'failed';
    error = e instanceof Error ? e.message : String(e);
    console.error('mail send failed', error);
  }
  await ws.run(
    `INSERT INTO outbox (workspace_id, id, ticket_id, to_addr, from_addr, subject, body_text, headers, driver, status, error, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    newId(),
    mail.ticketId ?? null,
    mail.to,
    mail.from,
    mail.subject,
    // Once a real driver has delivered it, the stored copy needs no live link.
    // With `log` the outbox *is* the mailbox, so the viewer hides it instead.
    mail.sensitive && status === 'sent' ? redactLinks(mail.text) : mail.text,
    JSON.stringify(mail.sensitive ? { ...headers, [SENSITIVE_HEADER]: '1' } : headers),
    driver,
    status,
    error ?? null,
    now(),
  );
  return error ? { status, error } : { status };
}

async function sendResend(env: Env, mail: OutboundMail, headers: Record<string, string>): Promise<void> {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY secret is not set');
  const { ['Reply-To']: replyTo, ...rest } = headers;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: mail.from, to: [mail.to], subject: mail.subject, text: mail.text, html: emailHtml(mail.text), headers: rest, reply_to: replyTo }),
  });
  if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function sendCloudflare(env: Env, mail: OutboundMail, headers: Record<string, string>): Promise<void> {
  if (!env.EMAIL) throw new Error('send_email binding EMAIL is not configured');
  const { EmailMessage } = await import('cloudflare:email');
  const raw = buildMime(mail, headers);
  await env.EMAIL.send(new EmailMessage(bareAddress(mail.from), mail.to, raw));
}

export function bareAddress(addr: string): string {
  const m = /<([^>]+)>/.exec(addr);
  return (m?.[1] ?? addr).trim();
}

// Header values come from user data (subjects, names); strip CR/LF so nobody
// can inject extra headers.
const clean = (v: string) => v.replace(/[\r\n]+/g, ' ');

/**
 * RFC 2047 for non-ASCII header values. One encoded-word may be at most 75
 * characters and must hold whole characters, so longer text becomes several
 * words on folded lines (a 250-character subject in German or Greek would
 * otherwise be one over-long word that strict servers and clients reject or
 * show undecoded).
 */
export function encodeWord(v: string): string {
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const utf8 = new TextEncoder();
  const words: string[] = [];
  let chunk = '';
  let bytes = 0;
  // Iterating a string yields code points, so a surrogate pair is never split.
  for (const ch of v) {
    const n = utf8.encode(ch).length;
    // 39 bytes -> 52 base64 characters; with "=?UTF-8?B?", "?=" and a header
    // name such as "Subject: " in front, the line stays within 76.
    if (bytes + n > 39) {
      words.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += ch;
    bytes += n;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${b64(w)}?=`).join('\r\n ');
}

/**
 * `"Display Name" <addr>` with the display name encoded when it isn't ASCII
 * (a workspace called "Müller Support" or "Atención al cliente"); raw 8-bit
 * bytes are not allowed in a header. ASCII addresses pass through unchanged.
 */
export function encodeAddress(v: string): string {
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  // Parsed with string ops, not one regex: `\s*"?([^"<]*?)"?\s*<` lets three
  // quantifiers compete for the same spaces, which backtracks polynomially on
  // long runs of whitespace (CodeQL js/polynomial-redos).
  const t = v.trim();
  const lt = t.indexOf('<');
  if (lt === -1 || !t.endsWith('>')) return v;
  const addr = t.slice(lt + 1, -1);
  if (!addr || addr.includes('<') || addr.includes('>')) return v;
  let name = t.slice(0, lt).trim();
  if (name.startsWith('"')) name = name.slice(1);
  if (name.endsWith('"')) name = name.slice(0, -1);
  if (name.includes('"')) return v;
  name = name.trim();
  if (!name) return `<${addr}>`;
  // An ASCII name keeps its quotes (it may hold a comma); an encoded one needs none.
  return /^[\x20-\x7e]*$/.test(name) ? `"${name}" <${addr}>` : `${encodeWord(name)} <${addr}>`;
}

function b64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function buildMime(mail: OutboundMail, headers: Record<string, string>): string {
  const lines = [
    `From: ${encodeAddress(clean(mail.from))}`,
    `To: ${clean(mail.to)}`,
    `Subject: ${encodeWord(clean(mail.subject))}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
  ];
  for (const [k, v] of Object.entries(headers)) lines.push(`${clean(k)}: ${clean(v)}`);
  // multipart/alternative: clients pick the HTML part, plain text stays the source of truth.
  const boundary = `fd-${newId()}`;
  const part = (type: string, content: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', (b64(content).match(/.{1,76}/g) ?? []).join('\r\n')].join('\r\n');
  lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  return lines.join('\r\n') + '\r\n\r\n' + part('text/plain', mail.text) + '\r\n' + part('text/html', emailHtml(mail.text)) + `\r\n--${boundary}--\r\n`;
}
