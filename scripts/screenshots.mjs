#!/usr/bin/env node
// Screenshots of the main pages in light/dark and desktop/phone, for design review
// and the README. Runs against a seeded instance (see scripts/seed-demo.mjs):
//   node scripts/screenshots.mjs <base-url> <out-dir> <credentials-file> [filter]
// The credentials file has "email: …" and "password: …" lines. Needs the
// playwright-core devDependency and a local Chrome.
import { chromium } from 'playwright-core';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [BASE, OUT, CRED, FILTER] = process.argv.slice(2);
if (!BASE || !OUT || !CRED) {
  console.error('usage: node scripts/screenshots.mjs <base-url> <out-dir> <credentials-file> [filter]');
  process.exit(1);
}
const cred = readFileSync(CRED, 'utf8');
const email = /email: (\S+)/.exec(cred)[1];
const password = /password: (\S+)/.exec(cred)[1];

const PUBLIC = [
  ['login', '/login'],
  ['web-form', '/w/demo/new'],
  ['help-center', '/w/demo/kb'],
  ['portal', '/w/demo/portal'],
];
const APP = [
  ['tickets', '/tickets'],
  ['ticket', '/tickets/2'],
  ['ticket-new', '/tickets/new'],
  ['board', '/tickets/board'],
  ['overview', '/overview'],
  ['reports', '/reports'],
  ['kb', '/kb'],
  ['contacts', '/contacts'],
  ['notifications', '/notifications'],
  ['account', '/account'],
  ['settings', '/settings'],
  ['settings-rules', '/settings/rules'],
  ['settings-team', '/settings/team'],
];
const MODES = [
  ['desktop-light', { width: 1440, height: 900 }, 'light'],
  ['desktop-dark', { width: 1440, height: 900 }, 'dark'],
  ['phone-light', { width: 375, height: 812 }, 'light'],
  ['phone-dark', { width: 375, height: 812 }, 'dark'],
];

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
// Sign in once and reuse the session for every mode: logins are rate limited.
let session;
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/login');
  await page.fill('input[name=email]', email);
  await page.fill('input[name=password]', password);
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login')), page.click('button[type=submit]')]);
  session = await ctx.storageState();
  await ctx.close();
}
for (const [mode, viewport, colorScheme] of MODES) {
  const opts = { viewport, colorScheme, deviceScaleFactor: 1, isMobile: viewport.width < 500 };
  for (const [pages, storageState] of [[PUBLIC, undefined], [APP, session]]) {
    const ctx = await browser.newContext({ ...opts, storageState });
    const page = await ctx.newPage();
    for (const [name, path] of pages) {
      if (FILTER && !`${name}-${mode}`.includes(FILTER)) continue;
      await page.goto(BASE + path, { waitUntil: 'networkidle' });
      await page.screenshot({ path: join(OUT, `${name}-${mode}.png`), fullPage: true });
    }
    await ctx.close();
  }
}
await browser.close();
console.log('screenshots written to', OUT);
