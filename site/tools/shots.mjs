// Screenshots of the site at phone and desktop widths, light and dark, plus the
// Open Graph image. Usage (from site/tools, after `npm install`):
//   node shots.mjs [base-url] [--og-only | --full]
// Default base URL is http://localhost:8799 (`npx wrangler dev --port 8799` in site/).
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const base = args.find((a) => a.startsWith('http')) || 'http://localhost:8799';
const out = path.join(here, '..', 'screenshots');
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
const problems = [];

if (!args.includes('--og-only')) {
  for (const [name, width, height] of [['phone', 390, 844], ['desktop', 1440, 900]]) {
    for (const scheme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      page.on('console', (m) => { if (m.type() === 'error') problems.push(`${name}/${scheme}: ${m.text()}`); });
      page.on('requestfailed', (r) => problems.push(`${name}/${scheme}: failed ${r.url()}`));
      page.on('request', (r) => { if (!r.url().startsWith(base) && !r.url().startsWith('data:')) problems.push(`external request ${r.url()}`); });
      await page.goto(base, { waitUntil: 'networkidle' });
      // Lazy images only load near the viewport: walk the page once so the full-page shot has them.
      await page.evaluate(async () => {
        document.documentElement.style.scrollBehavior = 'auto';
        for (let y = 0; y < document.body.scrollHeight; y += 600) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); }
        scrollTo(0, 0);
        await Promise.all([...document.images].map((i) => i.complete || new Promise((r) => { i.onload = i.onerror = r; })));
      });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 0) problems.push(`${name}/${scheme}: horizontal overflow ${overflow}px`);
      await page.screenshot({ path: path.join(out, `${name}-${scheme}.png`), fullPage: true });
      if (args.includes('--full')) {
        // Viewport-sized slices are easier to review than one very tall image.
        const total = await page.evaluate(() => document.body.scrollHeight);
        for (let i = 0, y = 0; y < total; i++, y += height) {
          await page.evaluate((v) => scrollTo(0, v), y);
          await page.waitForTimeout(80);
          await page.screenshot({ path: path.join(out, 'slices', `${name}-${scheme}-${String(i).padStart(2, '0')}.png`) });
        }
      }
      await ctx.close();
    }
  }
  // Narrowest and widest supported widths: only the overflow check.
  for (const width of [360, 768, 1024, 1600]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'networkidle' });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 0) problems.push(`${width}px: horizontal overflow ${overflow}px`);
    await ctx.close();
  }
}

// Open Graph image, rendered from tools/og.html with the site's own font and screenshot.
{
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 630 }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  await page.goto(`file://${path.join(here, 'og.html')}`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(here, '..', 'public', 'og.png') });
  await ctx.close();
}

await browser.close();
console.log(problems.length ? problems.join('\n') : 'no problems');
