#!/usr/bin/env node
// Smoke test for a deployed flaredesk. Read-mostly: logs in with the demo owner
// credentials (from ~/.flaredesk-demo-credentials), walks the main pages and
// checks security headers and the live-update socket.
//   node scripts/smoke.mjs https://flaredesk-demo.<you>.workers.dev
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.argv[2] || 'https://flaredesk-demo.aswincloud.workers.dev').replace(/\/+$/, '');
const cred = readFileSync(join(homedir(), '.flaredesk-demo-credentials'), 'utf8');
const email = /email: (\S+)/.exec(cred)[1];
const password = /password: (\S+)/.exec(cred)[1];
const cookies = new Map();
let failures = 0;

async function req(path, init = {}) {
  const headers = new Headers(init.headers);
  if (cookies.size) headers.set('Cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
  const res = await fetch(BASE + path, { ...init, headers, redirect: 'manual' });
  for (const sc of res.headers.getSetCookie()) {
    const [pair] = sc.split(';');
    const i = pair.indexOf('=');
    cookies.set(pair.slice(0, i), pair.slice(i + 1));
  }
  return res;
}

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + detail}`);
  if (!ok) failures++;
}

const login = await req('/login');
check('login page', login.status === 200);
check('CSP header', (login.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));
check('nosniff header', login.headers.get('x-content-type-options') === 'nosniff');
const res = await req('/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE },
  body: new URLSearchParams({ _csrf: cookies.get('fd_csrf'), email, password }),
});
check('login', res.status === 303, String(res.status));
const list = await req('/tickets');
const html = await list.text();
check('ticket list', list.status === 200 && html.includes('class="tickets"'));
const n = /href="\/tickets\/(\d+)"/.exec(html)?.[1];
check('has tickets', !!n);
if (n) check('ticket view', (await req(`/tickets/${n}`)).status === 200);
for (const p of ['/tickets?status=all&q=invoice', '/tickets/new', '/settings', '/settings/team', '/settings/sla', '/settings/email', '/settings/api-keys', '/settings/webhooks', '/settings/outbox', '/settings/start', '/settings/macros', '/settings/audit', '/account', '/reports', '/reports?days=90', '/settings/groups', '/settings/rules', '/kb', '/kb/new', '/contacts', '/settings/data', '/notifications', '/settings/fields', '/settings/blocked', '/contacts/orgs', '/overview', '/settings/tags']) {
  const r = await req(p);
  check(`GET ${p}`, r.status === 200, String(r.status));
}
for (const p of ['/static/app.css', '/static/app.js', '/static/htmx.min.js', '/static/favicon.svg', '/manifest.webmanifest']) {
  const r = await fetch(BASE + p);
  check(`asset ${p}`, r.status === 200 && Number(r.headers.get('content-length') ?? 1) > 0);
}
check('public web form', (await fetch(BASE + '/w/demo/new')).status === 200);
check('public help center', (await fetch(BASE + '/w/demo/kb')).status === 200);
check('api rejects anonymous', (await fetch(BASE + '/api/v1/tickets')).status === 401);

if (typeof WebSocket === 'function') {
  const ok = await new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/live', { headers: { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    const t = setTimeout(() => resolve(false), 8000);
    ws.onopen = () => ws.send('ping');
    ws.onmessage = (m) => {
      clearTimeout(t);
      ws.close();
      resolve(m.data === 'pong');
    };
    ws.onerror = () => {
      clearTimeout(t);
      resolve(false);
    };
  });
  check('live websocket ping/pong', ok);
}

console.log(failures ? `${failures} check(s) failed` : 'all smoke checks passed');
process.exit(failures ? 1 : 0);
