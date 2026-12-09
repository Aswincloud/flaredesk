#!/usr/bin/env node
// Seeds a fresh flaredesk install over HTTP with fake demo data, exercising the
// real flows (setup, settings, API, web form, portal). Usage:
//   node scripts/seed-demo.mjs https://flaredesk-demo.<you>.workers.dev
// Owner credentials are written to ~/.flaredesk-demo-credentials (mode 600),
// never to the repo. All names and addresses are fake (example.com).
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.argv[2] || '').replace(/\/+$/, '');
if (!/^https?:\/\//.test(BASE)) {
  console.error('usage: node scripts/seed-demo.mjs <base-url>');
  process.exit(1);
}
const CRED = join(homedir(), '.flaredesk-demo-credentials');
const OWNER_EMAIL = 'owner@example.com';

class Jar {
  cookies = new Map();
  async fetch(path, init = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await fetch(BASE + path, { ...init, headers, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i);
      const v = pair.slice(i + 1);
      if (/max-age=0/i.test(sc) || !v) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
    return res;
  }
  async post(path, fields) {
    if (!this.cookies.has('fd_csrf')) await this.fetch('/login');
    const body = new URLSearchParams({ _csrf: this.cookies.get('fd_csrf'), ...fields });
    return this.fetch(path, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });
  }
}

function must(res, ok, what) {
  if (!ok.includes(res.status)) throw new Error(`${what}: HTTP ${res.status}`);
  return res;
}

const owner = new Jar();
let password;
const setup = await owner.fetch('/setup');
if (setup.status === 200) {
  password = randomBytes(18).toString('base64url');
  must(
    await owner.post('/setup', { workspace: 'Acme Demo Support', slug: 'demo', name: 'Dana Demo', email: OWNER_EMAIL, password }),
    [303],
    'setup',
  );
  writeFileSync(CRED, `flaredesk demo (${BASE})\nemail: ${OWNER_EMAIL}\npassword: ${password}\n`, { mode: 0o600 });
  chmodSync(CRED, 0o600);
  console.log('created workspace; credentials in', CRED);
} else {
  if (!existsSync(CRED)) throw new Error('install already set up and no credentials file');
  password = /password: (\S+)/.exec(readFileSync(CRED, 'utf8'))[1];
  must(await owner.post('/login', { email: OWNER_EMAIL, password }), [303], 'login');
  console.log('logged in to existing workspace');
}

// A second agent via the invite flow.
const inv = await (await owner.post('/settings/team/invite', { email: 'sam.agent@example.com', role: 'agent' })).text();
const inviteLink = /\/invite\/[A-Za-z0-9_-]+/.exec(inv)?.[0];
if (inviteLink) {
  const sam = new Jar();
  await sam.fetch(inviteLink);
  await sam.post(inviteLink, { name: 'Sam Support', password: randomBytes(18).toString('base64url') });
}

const keyHtml = await (await owner.post('/settings/api-keys', { name: 'Demo seeding' })).text();
const key = /fdk_[A-Za-z0-9]{8}_[A-Za-z0-9_-]+/.exec(keyHtml)[0];
async function api(method, path, body) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json.data;
}

const tickets = [
  { subject: 'Cannot reset my password', body: 'I click "forgot password" but never get the email. Tried twice.', requester: { name: 'Alex Rivera', email: 'alex.rivera@example.com' }, priority: 'high', tags: ['account', 'login'] },
  { subject: 'Invoice #4411 charged twice', body: 'My card statement shows two charges of $49 for the same invoice.', requester: { name: 'Bea Chen', email: 'bea.chen@example.com' }, priority: 'urgent', tags: ['billing'] },
  { subject: 'Feature request: dark mode for the dashboard', body: 'Would love a dark theme, my eyes thank you in advance.', requester: { name: 'Chris Okafor', email: 'chris.okafor@example.com' }, priority: 'low', tags: ['feature-request'] },
  { subject: 'Export to CSV is missing columns', body: 'The export lacks the "region" and "owner" columns that the UI shows.', requester: { name: 'Dee Patel', email: 'dee.patel@example.com' }, priority: 'normal', tags: ['bug', 'export'] },
  { subject: 'How do I add a teammate?', body: 'We just hired someone, where do I invite them?', requester: { name: 'Eli Novak', email: 'eli.novak@example.com' }, priority: 'normal', tags: ['how-to'] },
  { subject: 'API returns 500 on large uploads', body: 'Uploading a 9 MB file via the API returns HTTP 500 every time.', requester: { name: 'Fay Romero', email: 'fay.romero@example.com' }, priority: 'high', tags: ['bug', 'api'] },
  { subject: 'Change billing address', body: 'We moved offices. New address: 1 Example Street, Example City.', requester: { name: 'Bea Chen', email: 'bea.chen@example.com' }, priority: 'low', tags: ['billing'] },
  { subject: 'Webhook signature does not verify', body: 'Our HMAC check fails for every delivery. Are we using the right secret?', requester: { name: 'Gus Lind', email: 'gus.lind@example.com' }, priority: 'normal', tags: ['api', 'webhooks'] },
];
const created = [];
for (const t of tickets) created.push(await api('POST', '/tickets', t));

const [pw, dup, dark, csv, howto, api500, , hook] = created;
await api('POST', `/tickets/${pw.number}/messages`, { body: 'Hi Alex, thanks for reaching out. Could you check your spam folder? I also re-sent the reset email just now.' });
await api('POST', `/tickets/${pw.number}/messages`, { body: 'Found it in spam, all good now. Thanks!', author: 'requester' });
await api('PATCH', `/tickets/${pw.number}`, { status: 'solved' });
await api('POST', `/tickets/${dup.number}/messages`, { body: 'Checked Stripe: duplicate charge confirmed, refund issued.', public: false });
await api('POST', `/tickets/${dup.number}/messages`, { body: 'Hi Bea, sorry about that! We refunded the duplicate charge; it will show in 5-10 days.' });
await api('PATCH', `/tickets/${dup.number}`, { status: 'pending' });
await api('PATCH', `/tickets/${dark.number}`, { status: 'on_hold', tags: ['feature-request', 'ui'] });
await api('POST', `/tickets/${csv.number}/messages`, { body: 'Reproduced on staging. Filed internally as BUG-123.', public: false });
await api('PATCH', `/tickets/${csv.number}`, { status: 'open' });
await api('POST', `/tickets/${howto.number}/messages`, { body: 'Hi Eli! Go to Settings → Team → Invite a teammate, and send them the link.' });
await api('PATCH', `/tickets/${howto.number}`, { status: 'solved' });
await api('PATCH', `/tickets/${api500.number}`, { priority: 'urgent' });
await api('POST', `/tickets/${hook.number}/messages`, { body: 'The signature covers "<timestamp>.<body>" — make sure you include the timestamp header value.' });

// Assign a few to the owner.
const me = /<option value="([0-9a-f-]{36})"[^>]*>Dana Demo<\/option>/.exec(await (await owner.fetch('/tickets/new')).text())?.[1];
if (me) for (const t of [dup, csv, api500]) await api('PATCH', `/tickets/${t.number}`, { assignee_id: me });

// One request through the public web form, like a real customer.
const visitor = new Jar();
await visitor.fetch('/w/demo/new');
await visitor.post('/w/demo/new', { name: 'Hana Ito', email: 'hana.ito@example.com', subject: 'Order arrived damaged', body: 'The box was crushed and the mug is broken. Can I get a replacement?' });

console.log(`seeded ${created.length + 1} tickets at ${BASE}`);
