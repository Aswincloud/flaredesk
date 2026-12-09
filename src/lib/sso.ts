import { clearStateCookie, configuredProviders, handleOAuthCallback, signToken, startOAuth, verifyRelay, verifyToken, type OAuthConfig } from '@aswincloud/auth';
import type { Env } from '../env';
import { hmacSha256Hex, randomToken, sha256Hex, timingSafeEqual } from './crypto';
import { now } from './db';

// Single sign-on with Google and Microsoft, in one of two modes:
//
// - broker: a central OAuth broker (AUTH_BROKER_URL) holds the provider apps
//   and hands back a short-lived relay token signed with this site's
//   RELAY_SECRET. Used by the hosted demo; nothing to register per install.
// - direct: the install has its own Google / Microsoft apps (client id +
//   secret) and talks to the providers itself.
//
// This module only answers "who did the provider say this is". Which agent
// that identity may become is decided in routes/sso.tsx.

export type SsoProvider = 'google' | 'microsoft';
export const SSO_PROVIDERS: readonly SsoProvider[] = ['google', 'microsoft'];
export const PROVIDER_LABEL: Record<SsoProvider, string> = { google: 'Google', microsoft: 'Microsoft' };

export function isSsoProvider(p: string | undefined): p is SsoProvider {
  return p === 'google' || p === 'microsoft';
}

export type SsoMode =
  | { kind: 'broker'; base: string; brokerUrl: string; site: string; relaySecret: string }
  | { kind: 'direct'; base: string; oauth: OAuthConfig };

/**
 * The configured PUBLIC_URL, or null. Unlike publicOrigin() there is no
 * fallback to the request's origin: the callback URL we hand to the broker or
 * the provider must never come from a Host header a client can set.
 */
export function configuredBase(env: Env): string | null {
  const configured = (env.PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/?#\s]+$/.test(configured) ? configured : null;
}

export function callbackUrl(base: string, provider: SsoProvider): string {
  return `${base}/auth/sso/${provider}/callback`;
}

export const STATE_COOKIE = 'fd_sso_state';

/** Which mode is active, or null when SSO is off (nothing configured, or no PUBLIC_URL). */
export function ssoMode(env: Env): SsoMode | null {
  const base = configuredBase(env);
  if (!base) return null;
  const broker = (env.AUTH_BROKER_URL ?? '').trim().replace(/\/+$/, '');
  if (broker && env.RELAY_SECRET) {
    // https only: the relay comes back through the browser, but the start URL
    // carries our nonce and must not be readable on the wire.
    if (!/^https:\/\/[^/?#\s]+(\/[^?#\s]*)?$/.test(broker)) return null;
    return { kind: 'broker', base, brokerUrl: broker, site: (env.AUTH_BROKER_SITE ?? '').trim() || 'flaredesk', relaySecret: env.RELAY_SECRET };
  }
  const clients: OAuthConfig['clients'] = {};
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) clients.google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  if (env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET) {
    clients.microsoft = { clientId: env.MICROSOFT_CLIENT_ID, clientSecret: env.MICROSOFT_CLIENT_SECRET, tenantId: (env.MICROSOFT_TENANT_ID ?? '').trim() || 'common' };
  }
  if (!clients.google && !clients.microsoft) return null;
  return {
    kind: 'direct',
    base,
    oauth: {
      clients,
      // Filled in by withSecret(); startOAuth/handleOAuthCallback need it.
      stateSecret: '',
      redirectUri: (p) => callbackUrl(base, p as SsoProvider),
      stateCookieName: STATE_COOKIE,
      // We want unverified identities back so an already-linked one can still
      // sign in; matching by email is refused for them in routes/sso.tsx.
      requireVerifiedEmail: false,
    },
  };
}

/**
 * Providers to offer. In broker mode both are shown without asking the
 * broker: it saves a network round trip on every login page, and if the
 * broker lacks one, the user gets a clear error back instead of a broken page.
 */
export function ssoProviders(env: Env): SsoProvider[] {
  const mode = ssoMode(env);
  if (!mode) return [];
  if (mode.kind === 'broker') return [...SSO_PROVIDERS];
  return configuredProviders(mode.oauth).filter((p): p is SsoProvider => isSsoProvider(p));
}

/**
 * Key for our own signed cookies and tokens (flow state, workspace picker).
 * SSO_STATE_SECRET when set; otherwise derived from secret material the mode
 * already requires (RELAY_SECRET, or the OAuth client secrets), with a fixed
 * label so the derived key is useless for anything else those secrets sign.
 */
export async function ssoSecret(env: Env, mode: SsoMode): Promise<string> {
  const own = (env.SSO_STATE_SECRET ?? '').trim();
  if (own.length >= 32) return own;
  const material =
    mode.kind === 'broker'
      ? mode.relaySecret
      : [mode.oauth.clients.google?.clientSecret ?? '', mode.oauth.clients.microsoft?.clientSecret ?? ''].join('\n');
  return hmacSha256Hex(material, 'flaredesk sso state key v1');
}

// --- The flow cookie ---------------------------------------------------------

export const FLOW_COOKIE = 'fd_sso';
export const FLOW_TTL = 10 * 60;
const FLOW_PURPOSE = 'fd_sso_flow';

/** What the round trip is for, carried in the signed flow cookie. */
export type Intent =
  | { k: 'login' }
  // Bound to the exact session that asked, so a link finishes only in it.
  | { k: 'link'; w: string; u: string; s: string }
  | { k: 'invite'; t: string }
  // A customer opening the portal of workspace `w`: ends in a contact-scoped
  // portal link, never in a session (see finishPortal in routes/sso.tsx).
  | { k: 'portal'; w: string };

export interface Flow {
  /** Nonce echoed by the broker in the relay (unused in direct mode, where the package's state cookie does that job). */
  n: string;
  p: SsoProvider;
  i: Intent;
}

export async function signFlow(secret: string, flow: Flow): Promise<string> {
  return signToken(secret, JSON.stringify(flow), FLOW_PURPOSE, FLOW_TTL);
}

export async function readFlow(secret: string, token: string | undefined): Promise<Flow | null> {
  if (!token || token.length > 2000) return null;
  const subject = await verifyToken(secret, token, FLOW_PURPOSE);
  if (!subject) return null;
  try {
    const f = JSON.parse(subject) as Flow;
    if (typeof f.n !== 'string' || f.n.length < 16 || !isSsoProvider(f.p) || !f.i || typeof f.i !== 'object') return null;
    if (f.i.k === 'login') return f;
    if (f.i.k === 'link' && typeof f.i.w === 'string' && typeof f.i.u === 'string' && typeof f.i.s === 'string') return f;
    if (f.i.k === 'invite' && typeof f.i.t === 'string') return f;
    if (f.i.k === 'portal' && typeof f.i.w === 'string' && f.i.w.length > 0 && f.i.w.length <= 64) return f;
    return null;
  } catch {
    return null;
  }
}

export function newNonce(): string {
  return randomToken(24);
}

/**
 * Where to send the browser to start. Broker: its start endpoint with our
 * site id, absolute callback and nonce. Direct: the provider's consent page,
 * plus the package's own state cookie (returned so the route can set it).
 */
export async function startUrl(mode: SsoMode, secret: string, provider: SsoProvider, nonce: string): Promise<{ location: string; setCookie?: string } | null> {
  if (mode.kind === 'broker') {
    const q = new URLSearchParams({ site: mode.site, return: callbackUrl(mode.base, provider), nonce });
    return { location: `${mode.brokerUrl}/api/oauth/${provider}/start?${q}` };
  }
  const res = await startOAuth({ ...mode.oauth, stateSecret: secret }, provider);
  const location = res.headers.get('Location');
  if (res.status !== 302 || !location) return null;
  const setCookie = res.headers.get('Set-Cookie');
  return setCookie ? { location, setCookie } : { location };
}

// --- The callback ------------------------------------------------------------

export interface Identity {
  provider: SsoProvider;
  providerUserId: string;
  email: string;
  emailVerified: boolean;
}

export type IdentityResult = { ok: true; id: Identity } | { ok: false; code: string };

const NONCE_TTL = 10 * 60 * 1000;
const EMAIL_OK = /^[^\s@<>]{1,200}@[^\s@<>]{1,200}$/;

/**
 * Turns the callback request into a provider identity. Never throws.
 * `clearCookies` collects Set-Cookie values the route must send back.
 */
export async function identityFromCallback(
  env: Env,
  mode: SsoMode,
  secret: string,
  provider: SsoProvider,
  flow: Flow,
  req: Request,
  clearCookies: string[],
): Promise<IdentityResult> {
  const url = new URL(req.url);
  if (mode.kind === 'direct') {
    const cfg = { ...mode.oauth, stateSecret: secret };
    clearCookies.push(clearStateCookie(cfg));
    const r = await handleOAuthCallback(cfg, provider, req);
    if (!r.ok) return { ok: false, code: r.error };
    if (!r.user.providerUserId || !EMAIL_OK.test(r.user.email)) return { ok: false, code: 'userinfo_failed' };
    return { ok: true, id: { provider, providerUserId: String(r.user.providerUserId), email: r.user.email.toLowerCase(), emailVerified: r.user.emailVerified } };
  }

  const relayError = url.searchParams.get('relay_error');
  if (relayError) return { ok: false, code: relayError.slice(0, 80) };
  const relay = url.searchParams.get('relay');
  if (!relay || relay.length > 4000) return { ok: false, code: 'missing_code' };
  const claims = await verifyRelay(mode.relaySecret, relay);
  if (!claims) return { ok: false, code: 'bad_relay' };
  // The nonce ties the relay to the browser that started this round trip.
  if (!claims.nonce || !timingSafeEqual(claims.nonce, flow.n)) return { ok: false, code: 'bad_state' };
  if (claims.provider !== provider) return { ok: false, code: 'provider_mismatch' };
  const email = claims.email.trim().toLowerCase();
  if (!EMAIL_OK.test(email)) return { ok: false, code: 'userinfo_failed' };
  const verified = claims.emailVerified !== false;
  // Without the provider's stable id, the verified email is the only key we
  // have; an unverified one would be a key anyone could claim.
  if (!claims.providerUserId && !verified) return { ok: false, code: 'email_not_verified' };
  // The broker doesn't burn relays and they live two minutes: each nonce
  // (and so each relay) is accepted once. Install-wide, before any workspace is known.
  const used = await env.DB.prepare("INSERT INTO sso_used_nonces (workspace_id, id, expires_at) VALUES ('', ?1, ?2) ON CONFLICT (id) DO NOTHING")
    .bind(await sha256Hex(claims.nonce), now() + NONCE_TTL)
    .run();
  if (!used.meta.changes) return { ok: false, code: 'replayed' };
  return { ok: true, id: { provider, providerUserId: claims.providerUserId ?? `email:${email}`, email, emailVerified: verified } };
}

/** User-facing text for a failure code (from us, the broker or the package). Never echoes the raw code except a short provider error. */
export function ssoErrorMessage(code: string, provider: SsoProvider): string {
  const name = PROVIDER_LABEL[provider];
  if (code.startsWith('provider_error:')) {
    const what = code.slice('provider_error:'.length);
    if (what === 'access_denied') return `Sign-in with ${name} was cancelled.`;
    return `${name} could not sign you in (${what.replace(/[^a-z0-9_.-]/gi, '').slice(0, 40)}). Try again.`;
  }
  switch (code) {
    case 'unknown_site':
      return `Sign-in with ${name} is not set up for this site yet. Use your password.`;
    case 'email_not_verified':
      return `${name} did not confirm that you own this email address, so it can't be used to find your account. Sign in with your password, then link ${name} from your account page.`;
    case 'missing_code':
      return `Sign-in with ${name} was cancelled or did not finish. Try again.`;
    case 'token_exchange_failed':
    case 'userinfo_failed':
      return `Could not finish signing in with ${name}. Try again in a moment.`;
    case 'provider_not_configured':
      return `Sign-in with ${name} is not available.`;
    case 'bad_state':
      return 'That sign-in attempt expired or was started in another browser. Try again.';
    default:
      // bad_relay, replayed, provider_mismatch and anything unknown.
      return 'That sign-in link is invalid or was already used. Try again.';
  }
}

/**
 * The same, worded for a customer on the portal page: they have no password
 * or account page, only the "email me a link" form next to the buttons.
 */
export function portalSsoErrorMessage(code: string, provider: SsoProvider): string {
  const name = PROVIDER_LABEL[provider];
  switch (code) {
    case 'email_not_verified':
      return `${name} did not confirm that you own this email address, so it can't be used to show your requests. Get a link by email instead.`;
    case 'unknown_site':
      return `Sign-in with ${name} is not set up for this site yet. Get a link by email instead.`;
    case 'provider_not_configured':
      return `Sign-in with ${name} is not available. Get a link by email instead.`;
    default:
      return ssoErrorMessage(code, provider);
  }
}

/**
 * A stored password hash that no password can match: verifyPassword() only
 * accepts `pbkdf2-sha256$…`. Used for agents who joined with SSO; they can
 * set a real password through "Forgot your password?".
 */
export function unusablePasswordHash(): string {
  return `sso-only$${randomToken()}`;
}

/**
 * Linking a sign-in method is a lasting way in, so it needs a recent sign-in:
 * a session younger than this (made by password, Google or Microsoft) counts,
 * like GitHub's sudo mode; an older one needs the current password.
 */
export const FRESH_SESSION_MS = 15 * 60 * 1000;

export async function sessionIsFresh(db: D1Database, workspaceId: string, sessionId: string): Promise<boolean> {
  const s = await db.prepare('SELECT created_at FROM sessions WHERE workspace_id = ?1 AND id = ?2').bind(workspaceId, sessionId).first<{ created_at: number }>();
  return !!s && now() - s.created_at <= FRESH_SESSION_MS;
}

export function hasUsablePassword(hash: string | null | undefined): boolean {
  return !!hash && hash.startsWith('pbkdf2-sha256$');
}

const ACCOUNT_MESSAGES = new Map<string, { error?: string; notice?: string }>([
  ['linked', { notice: 'Account linked. You can now sign in with it.' }],
  ['already_linked', { notice: 'That account was already linked to you.' }],
  ['provider_linked', { error: 'You already have an account linked for that provider. Unlink it first to link a different one.' }],
  ['unlinked', { notice: 'Account unlinked.' }],
  ['link_conflict', { error: 'That account is already linked to another teammate in this workspace.' }],
  ['unlink_last', { error: 'This is your only way to sign in. Set a password first (Forgot your password?), then unlink it.' }],
  ['wrong_password', { error: 'Wrong password.' }],
  ['too_many', { error: 'Too many attempts. Try again later.' }],
  ['stale_session', { error: 'For your security, sign out and sign in again, then link the account within 15 minutes.' }],
  ['reauth', { error: 'For your security, enter your password, or sign out and sign in again and link within 15 minutes.' }],
  ['link_session', { error: 'The link was started from another session. Start it again from this page.' }],
  ['link_cancelled', { error: 'Linking was cancelled.' }],
  ['link_failed', { error: 'Linking did not finish. Try again.' }],
  ['unavailable', { error: 'Sign-in with that provider is not available.' }],
]);

/** Flash for the account page after an SSO link/unlink redirect (fixed codes only). */
export function accountSsoMessage(code: string | undefined): { error?: string; notice?: string } | undefined {
  return code ? ACCOUNT_MESSAGES.get(code) : undefined;
}
