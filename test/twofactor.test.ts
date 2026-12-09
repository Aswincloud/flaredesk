import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, totpAt, verifyTotp } from '../src/lib/totp';
import { Browser, makeWorkspace, type TestWorkspace } from './helpers';

const step = () => Math.floor(Date.now() / 30_000);

async function enable(w: TestWorkspace): Promise<{ secret: string; codes: string[] }> {
  await w.browser.post('/account/2fa/start');
  const secret = (await env.DB.prepare('SELECT totp_pending FROM users WHERE id = ?1').bind(w.userId).first<{ totp_pending: string }>())!.totp_pending;
  const res = await w.browser.post('/account/2fa/confirm', { code: await totpAt(secret, step()) });
  const html = await res.text();
  expect(html).toContain('Two-factor authentication is on');
  const codes = /class="secret recovery-codes">([^<]+)</.exec(html)![1]!.split('\n');
  expect(codes).toHaveLength(10);
  return { secret, codes };
}

describe('TOTP', () => {
  it('matches the RFC 6238 test vector', async () => {
    const secret = base32Encode(new TextEncoder().encode('12345678901234567890'));
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(new TextDecoder().decode(base32Decode(secret))).toBe('12345678901234567890');
    expect(await totpAt(secret, 1)).toBe('287082'); // T = 59s
    expect(await totpAt(secret, 37037036)).toBe('081804'); // T = 1111111109s
    expect(await verifyTotp(secret, '287082', 59_000)).toBe(1);
    expect(await verifyTotp(secret, '287082', 59_000, 1)).toBeNull(); // replay of the same step
    expect(await verifyTotp(secret, 'abc', 59_000)).toBeNull();
  });
});

describe('two-factor login', () => {
  it('requires a code after the password once enabled', async () => {
    const w = await makeWorkspace();
    const { secret } = await enable(w);
    // Enabling keeps this session.
    expect((await w.browser.get('/tickets')).status).toBe(200);

    const b = new Browser();
    const login = await b.post('/login', { email: w.email, password: w.password });
    expect(login.headers.get('Location')).toBe('/login/2fa');
    expect((await b.get('/tickets')).status).toBe(303); // no session yet
    expect((await b.post('/login/2fa', { code: '000000' })).status).toBe(401);
    // The code used to enable 2FA can't be replayed; use the next step.
    const ok = await b.post('/login/2fa', { code: await totpAt(secret, step() + 1) });
    expect(ok.headers.get('Location')).toBe('/tickets');
    expect((await b.get('/tickets')).status).toBe(200);
  });

  it('accepts each recovery code once and locks the challenge after 5 failures', async () => {
    const w = await makeWorkspace();
    const { codes } = await enable(w);
    const b = new Browser();
    await b.post('/login', { email: w.email, password: w.password });
    expect((await b.post('/login/2fa', { code: codes[0]!.toUpperCase() })).headers.get('Location')).toBe('/account?recovery=1');

    const c2 = new Browser();
    await c2.post('/login', { email: w.email, password: w.password });
    expect((await c2.post('/login/2fa', { code: codes[0]! })).status).toBe(401);
    for (let i = 0; i < 4; i++) await c2.post('/login/2fa', { code: '111111' });
    // Challenge is dead now, even with a valid recovery code.
    expect((await c2.post('/login/2fa', { code: codes[1]! })).headers.get('Location')).toBe('/login');
  });

  it('a password reset does not bypass the second factor', async () => {
    const w = await makeWorkspace();
    await enable(w);
    const anon = new Browser();
    await anon.post('/forgot', { email: w.email });
    const mail = (await env.DB.prepare("SELECT body_text FROM outbox WHERE workspace_id = ?1 AND subject LIKE 'Reset your%' ORDER BY created_at DESC").bind(w.workspaceId).first<{ body_text: string }>())!;
    const token = /\/reset\/([A-Za-z0-9_-]+)/.exec(mail.body_text)![1];
    const res = await anon.post(`/reset/${token}`, { password: 'a whole new password' });
    expect(res.headers.get('Location')).toBe('/login/2fa');
    expect((await anon.get('/tickets')).status).toBe(303);
  });

  it('turning it off needs the password and a code', async () => {
    const w = await makeWorkspace();
    const { codes } = await enable(w);
    expect((await w.browser.post('/account/2fa/disable', { password: 'wrong', code: codes[0]! })).status).toBe(400);
    expect((await w.browser.post('/account/2fa/disable', { password: w.password, code: codes[0]! })).status).toBe(200);
    const u = await env.DB.prepare('SELECT totp_secret FROM users WHERE id = ?1').bind(w.userId).first<{ totp_secret: string | null }>();
    expect(u!.totp_secret).toBeNull();
    const b = new Browser();
    expect((await b.post('/login', { email: w.email, password: w.password })).headers.get('Location')).toBe('/tickets');
  });
});
