#!/usr/bin/env node
// Adds the post-v0.1 features to an already seeded demo (macros, help-center
// articles, a group, a rule, a saved view, CSAT ratings), through the real UI.
// Idempotent: skips anything that already exists. All data is fake.
//   node scripts/enrich-demo.mjs [https://flaredesk-demo.<you>.workers.dev]
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.argv[2] || 'https://flaredesk-demo.aswincloud.workers.dev').replace(/\/+$/, '');
const cred = readFileSync(join(homedir(), '.flaredesk-demo-credentials'), 'utf8');
const EMAIL = /email: (\S+)/.exec(cred)[1];
const PASSWORD = /password: (\S+)/.exec(cred)[1];

const cookies = new Map();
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
async function post(path, fields) {
  if (!cookies.has('fd_csrf')) await req('/login');
  const body = new URLSearchParams();
  body.set('_csrf', cookies.get('fd_csrf'));
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x);
  const res = await req(path, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });
  if (res.status >= 400) throw new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}
const page = async (path) => (await req(path)).text();

await post('/login', { email: EMAIL, password: PASSWORD });

// Macros
const macros = await page('/settings/macros');
const MACROS = [
  { name: 'Thanks, solved', body: 'Hi {{requester.first_name}},\n\nGlad we could sort this out. I am marking #{{ticket.number}} as solved; just reply if anything else comes up.\n\nBest,\n{{agent.first_name}}', set_status: 'solved' },
  { name: 'Need more details', body: 'Hi {{requester.first_name}},\n\nThanks for reaching out. Could you send a screenshot and the exact time it happened? That helps us find it quickly.\n\nBest,\n{{agent.first_name}}', set_status: 'pending' },
  { name: 'Escalated to engineering', body: 'Escalated to engineering with logs attached. Check back in 24h.', is_note: '1' },
];
for (const m of MACROS) if (!macros.includes(`>${m.name}<`)) await post('/settings/macros', m);

// Help center
const kb = await page('/kb');
const ARTICLES = [
  { title: 'How to reset your password', category: 'Account', body: 'If you forgot your password:\n\n1. Open the login page\n2. Click **Forgot your password?**\n3. Follow the link we email you (valid for one hour)\n\nStill stuck? [Contact us](/w/demo/new).' },
  { title: 'Understanding your invoice', category: 'Billing', body: '## Line items\nEach invoice lists one line per seat and add-on.\n\n## Changing the company name\nUpdate it under **Settings → Billing** before the next invoice is issued.' },
  { title: 'Exporting your data to CSV', category: 'Account', body: 'Go to **Reports** and choose **Export CSV**. The file includes every ticket created in the selected period.' },
];
for (const a of ARTICLES) if (!kb.includes(`>${a.title}<`)) await post('/kb/new', { ...a, published: '1' });

// Group with round robin containing every agent, made the default
const groups = await page('/settings/groups');
if (!groups.includes('value="Tier 1"')) {
  await post('/settings/groups', { name: 'Tier 1' });
  const g = await page('/settings/groups');
  const id = /action="\/settings\/groups\/([0-9a-f-]{36})"/.exec(g)[1];
  const members = [...g.matchAll(/name="members" value="([0-9a-f-]{36})"/g)].map((m) => m[1]);
  await post(`/settings/groups/${id}`, { name: 'Tier 1', round_robin: '1', members: [...new Set(members)] });
  await post('/settings/groups/default', { group: id });
}

// Rule
const rules = await page('/settings/rules');
if (!rules.includes('Urgent words')) {
  await post('/settings/rules', {
    name: 'Urgent words',
    event: 'created',
    cond_0: 'subject_contains',
    cond_0_text: 'down',
    action_0: 'set_priority:urgent',
    action_1: 'add_tag',
    action_1_text: 'outage',
  });
}

// Public "Topic" dropdown on the web form, routed by a rule
const fieldsPage = await page('/settings/fields');
if (!fieldsPage.includes('<code>topic</code>')) {
  await post('/settings/fields', { label: 'Topic', type: 'select', options: 'Billing, Technical, Account, Other', public: '1' });
}
const fieldsNow = await page('/settings/fields');
const rulesNow = await page('/settings/rules');
const topicOpt = /value="field:([0-9a-f-]{36}):Billing"/.exec(rulesNow);
if (topicOpt && !rulesNow.includes('Billing topic')) {
  await post('/settings/rules', { name: 'Billing topic', event: 'created', cond_0: `field:${topicOpt[1]}:Billing`, action_0: 'add_tag', action_0_text: 'billing' });
}
void fieldsNow;
// A time-based follow-up rule, so "quiet for N hours" rules are visible in the demo.
if (!rulesNow.includes('Nudge quiet customers')) {
  await post('/settings/rules', {
    name: 'Nudge quiet customers',
    event: 'idle',
    idle_hours: '72',
    cond_0: 'status:pending',
    action_0: 'send_reply',
    action_0_text: 'Hi {{requester.first_name}}, just checking in on #{{ticket.number}}: do you still need help? Reply to this email and we will pick it up.',
    action_1: 'add_tag',
    action_1_text: 'nudged',
  });
}

// A month of fake history (via the real JSON import) so reports and the heatmap have data.
const history = await page('/tickets?status=all&q=tag%3Ahistory');
if (!history.includes('class="ticket-row')) {
  const subjects = ['Cannot log in', 'Invoice question', 'Refund request', 'App crashes on start', 'Change my email', 'Feature request: dark mode', 'Password reset link expired', 'Slow dashboard', 'Export to CSV', 'Billing address update'];
  const tagsFor = ['login', 'billing', 'billing', 'bug', 'account', 'feature-request', 'login', 'performance', 'feature-request', 'billing'];
  const names = ['Ava Example', 'Ben Sample', 'Cleo Demo', 'Dev Placeholder', 'Eli Test', 'Fay Example', 'Gus Sample', 'Hana Demo'];
  const now = Date.now();
  const tickets = [];
  for (let i = 0; i < 42; i++) {
    const created = now - ((i * 17) % 30) * 86400_000 - ((i * 7) % 10 + 8) * 3600_000;
    const k = i % subjects.length;
    const solved = i % 4 !== 0;
    const fr = created + (((i * 37) % 300) + 15) * 60_000;
    tickets.push({
      subject: subjects[k],
      status: solved ? (i % 3 === 0 ? 'closed' : 'solved') : i % 2 ? 'open' : 'pending',
      priority: ['low', 'normal', 'normal', 'high', 'urgent'][i % 5],
      channel: ['email', 'web', 'api', 'email'][i % 4],
      requester_email: `${names[i % names.length].split(' ')[0].toLowerCase()}${i}@example.com`,
      tags: [tagsFor[k], 'history'],
      created_at: new Date(created).toISOString(),
      updated_at: new Date(fr).toISOString(),
      first_responded_at: new Date(fr).toISOString(),
      solved_at: solved ? new Date(fr + ((i * 53) % 2000 + 60) * 60_000).toISOString() : null,
      messages: [
        { author_type: 'contact', author_name: names[i % names.length], public: true, body: `Hi, ${subjects[k].toLowerCase()} - can you help?`, created_at: new Date(created).toISOString() },
        { author_type: 'agent', author_name: 'Dana Demo', public: true, body: 'Thanks for reaching out! Looking into it now.', created_at: new Date(fr).toISOString() },
      ],
    });
  }
  const doc = JSON.stringify({ format: 'flaredesk-export', version: 1, tickets });
  if (!cookies.has('fd_csrf')) await req('/login');
  const fd = new FormData();
  fd.set('_csrf', cookies.get('fd_csrf'));
  fd.set('file', new Blob([doc], { type: 'application/json' }), 'history.json');
  const r = await req('/settings/data/import', { method: 'POST', body: fd, headers: { Origin: BASE } });
  if (r.status !== 200) throw new Error(`history import: HTTP ${r.status}`);
}

// Saved view
const list = await page('/tickets');
// The page HTML-escapes the name ("Urgent &amp; high"); matching the raw text
// never succeeded, so every run added another copy.
if (!list.includes('Urgent &amp; high') && !list.includes('Urgent & high')) await post('/tickets/views', { name: 'Urgent & high', query: 'priority=urgent', shared: '1' });

// CSAT: solve two open tickets and answer the surveys from the outbox.
const outbox = await page('/settings/outbox');
if (!outbox.includes('How did we do?')) {
  const open = [...(await page('/tickets?status=open')).matchAll(/href="\/tickets\/(\d+)"/g)].map((m) => m[1]);
  for (const n of [...new Set(open)].slice(0, 2)) {
    await post(`/tickets/${n}/update`, { status: 'solved' });
  }
  const ob = await page('/settings/outbox');
  const ids = [...ob.matchAll(/href="\/settings\/outbox\/([^"]+)"[^>]*>How did we do\?/g)].map((m) => m[1]);
  let rating = 'good';
  for (const id of ids.slice(0, 2)) {
    const mail = await page(`/settings/outbox/${id}`);
    const token = /\/csat\/([A-Za-z0-9_-]+)\?r=good/.exec(mail)?.[1];
    if (!token) continue;
    await post(`/csat/${token}`, { rating, comment: rating === 'good' ? 'Quick and friendly, thanks!' : 'Took a while to get an answer.' });
    rating = 'bad';
  }
}

// Time logged on a few active tickets, so the ticket Time card and the
// Reports "Time logged" column have something to show.
const active = [...new Set([...(await page('/tickets')).matchAll(/href="\/tickets\/(\d+)"/g)].map((m) => m[1]))].slice(0, 4);
const spent = [['25m', 'Reproduced the issue'], ['1h 10m', 'Investigated logs'], ['15m', 'Wrote reply'], ['40m', 'Call with customer']];
for (const [i, n] of active.entries()) {
  if ((await page(`/tickets/${n}`)).includes('none logged')) await post(`/tickets/${n}/time`, { duration: spent[i][0], note: spent[i][1] });
}

// An organization grouping the fake requesters by domain.
if (!(await page('/contacts/orgs')).includes('Example Corp')) await post('/contacts/orgs', { name: 'Example Corp', domain: 'example.com' });

console.log('demo enriched');
