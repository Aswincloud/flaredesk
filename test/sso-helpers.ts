import { signRelay } from '@aswincloud/auth';
import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, vi } from 'vitest';
import type { Env } from '../src/env';
import { app } from '../src/index';
import { BASE, Browser } from './helpers';

// Shared by the SSO tests: envs per mode, a browser bound to one, a mock
// broker (signed relays) and mock Google / Microsoft endpoints.

export const BROKER = 'https://broker.test';
export const RELAY_SECRET = 'relay-secret-for-the-tests-0123456789';
export const brokerEnv = { ...env, AUTH_BROKER_URL: BROKER, RELAY_SECRET } as Env;
export const directEnv = {
  ...env,
  GOOGLE_CLIENT_ID: 'google-client',
  GOOGLE_CLIENT_SECRET: 'google-secret',
  MICROSOFT_CLIENT_ID: 'ms-client',
  MICROSOFT_CLIENT_SECRET: 'ms-secret',
} as Env;

/** A browser talking to the app with a chosen env (SSO settings differ per test). */
export class SsoBrowser extends Browser {
  constructor(readonly env: Env) {
    super();
  }

  override async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('Cookie', this.cookieHeader());
    if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', this.ip);
    const url = path.startsWith('http') ? path : BASE + path;
    const res = await app.fetch(new Request(url, { ...init, headers, redirect: 'manual' }), this.env, createExecutionContext());
    this.store(res);
    return res;
  }

  clone(): SsoBrowser {
    const b = new SsoBrowser(this.env);
    b.cookies = new Map(this.cookies);
    b.ip = this.ip;
    return b;
  }
}

/**
 * Follows the start to the (mock) broker and returns the nonce it was given.
 * Link-started flows (GET) redirect; form-started ones (POST) answer with a
 * same-site page that forwards via a Refresh header, because CSP form-action
 * 'self' makes browsers block a POST that redirects off-site.
 */
export async function brokerStart(b: SsoBrowser, provider = 'google', path = `/auth/sso/${provider}`, form?: Record<string, string>): Promise<string> {
  const res = form ? await b.post(path, form) : await b.get(path);
  let target: string;
  if (form) {
    expect(res.status).toBe(200);
    expect(res.headers.get('Location')).toBeNull();
    expect(res.headers.get('Content-Security-Policy') ?? '').toContain("form-action 'self'");
    const refresh = res.headers.get('Refresh') ?? '';
    expect(refresh).toMatch(/^0; url=https:\/\//);
    target = refresh.slice('0; url='.length);
    // The visible fallback link points to the same place.
    const html = await res.text();
    expect(html).toContain(`data-sso-location="${target.replaceAll('&', '&amp;')}"`);
  } else {
    expect(res.status).toBe(302);
    target = res.headers.get('Location')!;
  }
  const loc = new URL(target);
  expect(`${loc.origin}${loc.pathname}`).toBe(`${BROKER}/api/oauth/${provider}/start`);
  return loc.searchParams.get('nonce')!;
}

export interface Who {
  email: string;
  sub?: string;
  verified?: boolean;
  provider?: string;
}

export async function relay(nonce: string, who: Who, ttl?: number): Promise<string> {
  const claims = {
    email: who.email,
    provider: who.provider ?? 'google',
    nonce,
    ...(who.sub ? { providerUserId: who.sub } : {}),
    ...(who.verified === false ? { emailVerified: false } : {}),
  };
  return ttl === undefined ? signRelay(RELAY_SECRET, claims) : signRelay(RELAY_SECRET, claims, ttl);
}

export const callback = (b: SsoBrowser, r: string, provider = 'google') => b.get(`/auth/sso/${provider}/callback?relay=${encodeURIComponent(r)}`);

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function msIdToken(claims: Record<string, unknown>): string {
  const tid = 'tenant-1';
  const body = { aud: 'ms-client', exp: Math.floor(Date.now() / 1000) + 600, tid, iss: `https://login.microsoftonline.com/${tid}/v2.0`, ...claims };
  return `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify(body))}.sig`;
}

/** Fakes the provider endpoints; records what flaredesk sent. */
export function mockProviders(user: { google?: Record<string, unknown>; graph?: Record<string, unknown>; idToken?: string }) {
  const calls: { url: string; body: string }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, body: init?.body ? String(init.body) : '' });
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'g-access' });
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json(user.google ?? {});
    if (url.startsWith('https://login.microsoftonline.com/')) return Response.json({ access_token: 'm-access', ...(user.idToken ? { id_token: user.idToken } : {}) });
    if (url === 'https://graph.microsoft.com/v1.0/me') return Response.json(user.graph ?? {});
    return new Response('unexpected', { status: 500 });
  });
  return calls;
}

export async function directStart(b: SsoBrowser, provider: 'google' | 'microsoft'): Promise<string> {
  const res = await b.get(`/auth/sso/${provider}`);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get('Location')!);
  expect(loc.searchParams.get('redirect_uri')).toBe(`https://desk.test/auth/sso/${provider}/callback`);
  expect(b.cookies.has('fd_sso_state')).toBe(true);
  return loc.searchParams.get('state')!;
}
