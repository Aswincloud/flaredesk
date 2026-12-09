import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound } from '../src/channels/email';
import type { Deps } from '../src/lib/context';
import { Browser, inviteAgent, makeWorkspace, uniq } from './helpers';

// Second hardening pass: one regression test per finding in docs/security-review.md (#18 onwards).

const deps: Deps = { env, waitUntil: (p) => void p.catch(() => {}), origin: 'https://desk.test' };

async function rows<T>(sql: string, ...p: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...p).all<T>()).results;
}

function mail(from: string, to: string, subject: string, id: string): string {
  return [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${id}@attacker.test>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'hello', ''].join('\r\n');
}

describe('#18 auto-acknowledgement backscatter', () => {
  it('stops acknowledging one address after a few mails an hour (forged From mail-bombing)', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    for (let i = 0; i < 8; i++) {
      const r = await handleInbound(deps, { from: 'bounce@attacker.test', to, raw: mail('victim@example.org', to, `Cheap pills ${i}`, `bomb${i}`) });
      // The mail is still filed: only the reply to the (possibly forged) sender is withheld.
      expect(r.action).toBe('created');
    }
    const acks = await rows("SELECT id FROM outbox WHERE workspace_id = ?1 AND to_addr = 'victim@example.org'", w.workspaceId);
    expect(acks.length).toBe(5);
  });
});

describe("#19 a slug change cannot capture another workspace's inbound address", () => {
  it('refuses a slug that equals an extra address of another workspace', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const local = uniq('billing').toLowerCase();
    const added = await a.browser.post('/settings/email/routes', { address: `${local}@example.com` });
    expect(added.status).toBe(200);

    const res = await b.browser.post('/settings', { name: 'B', slug: local });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('That slug is taken');

    // Mail to A's address still lands in A.
    const r = await handleInbound(deps, { from: 'c@example.org', to: `${local}@example.com`, raw: mail('c@example.org', `${local}@example.com`, 'Invoice', uniq('m')) });
    expect(r.action).toBe('created');
    expect(await rows('SELECT id FROM tickets WHERE workspace_id = ?1', a.workspaceId)).toHaveLength(1);
    expect(await rows('SELECT id FROM tickets WHERE workspace_id = ?1', b.workspaceId)).toHaveLength(0);
  });
});

describe('#20 a removed or demoted admin leaves no way back in', () => {
  async function pendingInvite(admin: Browser, email: string): Promise<string> {
    const page = await (await admin.post('/settings/team/invite', { email, role: 'admin' })).text();
    return /\/invite\/([A-Za-z0-9_-]+)/.exec(page)![1]!;
  }
  const memberId = async (workspaceId: string, email: string) =>
    (await rows<{ id: string }>('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2', workspaceId, email))[0]!.id;

  it('revokes invites they had pending when removed', async () => {
    const w = await makeWorkspace();
    const admin = await inviteAgent(w, 'mallory@example.com', 'admin');
    const token = await pendingInvite(admin, 'mallory-two@example.com');
    expect((await new Browser().get(`/invite/${token}`)).status).toBe(200);
    const res = await w.browser.post(`/settings/team/${await memberId(w.workspaceId, 'mallory@example.com')}/remove`);
    expect(res.status).toBe(303);
    expect((await new Browser().get(`/invite/${token}`)).status).not.toBe(200);
    const back = await new Browser().post(`/invite/${token}`, { name: 'Mallory Two', password: 'agent password 123' });
    expect(back.status).not.toBe(303);
  });

  it('revokes them when demoted to agent', async () => {
    const w = await makeWorkspace();
    const admin = await inviteAgent(w, 'mallory@example.com', 'admin');
    const token = await pendingInvite(admin, 'mallory-two@example.com');
    await w.browser.post(`/settings/team/${await memberId(w.workspaceId, 'mallory@example.com')}/role`, { role: 'agent' });
    expect((await new Browser().get(`/invite/${token}`)).status).not.toBe(200);
  });
});

describe('#21 changing the password kills reset links already requested', () => {
  it('rejects the old link afterwards', async () => {
    const w = await makeWorkspace();
    await new Browser().post('/forgot', { email: w.email });
    const sent = await rows<{ body_text: string }>('SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2 ORDER BY created_at DESC LIMIT 1', w.workspaceId, w.email);
    const token = /\/reset\/([A-Za-z0-9_-]+)/.exec(sent[0]!.body_text)![1]!;
    expect((await new Browser().get(`/reset/${token}`)).status).toBe(200);
    const ok = await w.browser.post('/account/password', { current: w.password, password: 'a different password' });
    expect(ok.status).toBeLessThan(400);
    expect((await new Browser().get(`/reset/${token}`)).status).toBe(404);
  });
});

describe('#22 mail links ignore the request Host', () => {
  it('builds reset links from PUBLIC_URL, not from a spoofed Host header', async () => {
    const w = await makeWorkspace();
    // What a self-hosted runtime behind a proxy sees when the client sends "Host: evil.test".
    const first = await exports.default.fetch(new Request('https://evil.test/forgot'));
    const cookie = first.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const csrf = /fd_csrf=([^;]+)/.exec(cookie)![1]!;
    const fd = new FormData();
    fd.set('_csrf', csrf);
    fd.set('email', w.email);
    const res = await exports.default.fetch(new Request('https://evil.test/forgot', { method: 'POST', body: fd, headers: { Cookie: cookie, 'CF-Connecting-IP': '10.9.8.7' } }));
    expect(res.status).toBe(200);
    const sent = await rows<{ body_text: string }>('SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2', w.workspaceId, w.email);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body_text).toContain('https://desk.test/reset/');
    expect(sent[0]!.body_text).not.toContain('evil.test');
  });
});

describe('#23 collaborators cannot open tickets for customers by forwarding mail', () => {
  it('files an authenticated forward from a collaborator as mail from the collaborator', async () => {
    const w = await makeWorkspace();
    await inviteAgent(w, 'helper@example.com', 'collaborator');
    const to = `${w.slug}@example.com`;
    const raw =
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=pass header.from=example.com\r\n' +
      `From: helper@example.com\r\nTo: ${to}\r\nSubject: Fwd: Refund please\r\nMessage-ID: <${uniq('fwd')}@corp.test>\r\n\r\n` +
      'FYI\r\n\r\n---------- Forwarded message ---------\r\nFrom: Big Customer <ceo@client.test>\r\nSubject: Refund please\r\n\r\nRefund everything.\r\n';
    const r = await handleInbound(deps, { from: 'helper@example.com', to, raw });
    expect(r.action).toBe('created');
    const t = await rows<{ email: string }>('SELECT c.email FROM tickets t JOIN contacts c ON c.id = t.contact_id WHERE t.workspace_id = ?1 AND t.number = ?2', w.workspaceId, r.ticket);
    expect(t[0]!.email).toBe('helper@example.com');
    expect(await rows("SELECT id FROM contacts WHERE workspace_id = ?1 AND email = 'ceo@client.test'", w.workspaceId)).toHaveLength(0);
  });
});
