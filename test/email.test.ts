import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleInbound } from '../src/channels/email';
import type { Deps } from '../src/lib/context';
import { makeWorkspace } from './helpers';

const deps: Deps = { env, waitUntil: (p) => void p.catch(() => {}), origin: 'https://desk.test' };

function mime(o: { from: string; to: string; subject: string; body: string; messageId: string; inReplyTo?: string; extra?: string; attachment?: { name: string; content: string } }): string {
  const head = [
    `From: ${o.from}`,
    `To: ${o.to}`,
    `Subject: ${o.subject}`,
    `Message-ID: ${o.messageId}`,
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.inReplyTo}`] : []),
    ...(o.extra ? [o.extra] : []),
    'MIME-Version: 1.0',
  ];
  if (!o.attachment) return [...head, 'Content-Type: text/plain; charset=utf-8', '', o.body, ''].join('\r\n');
  return [
    ...head,
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    o.body,
    '--b1',
    `Content-Type: text/plain; name="${o.attachment.name}"`,
    `Content-Disposition: attachment; filename="${o.attachment.name}"`,
    'Content-Transfer-Encoding: base64',
    '',
    btoa(o.attachment.content),
    '--b1--',
    '',
  ].join('\r\n');
}

async function rows<T>(sql: string, ...p: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...p).all<T>()).results;
}

describe('inbound email', () => {
  it('creates a ticket, acknowledges, and threads replies via In-Reply-To', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const r = await handleInbound(deps, {
      from: 'erin@example.com',
      to,
      raw: mime({ from: 'Erin <erin@example.com>', to, subject: 'Cannot log in', body: 'Help me', messageId: '<m1@mail.example.com>', attachment: { name: 'log.txt', content: 'stack trace' } }),
    });
    expect(r.action).toBe('created');
    const n = r.ticket!;
    const t = (await rows<{ channel: string; subject: string; id: string }>('SELECT * FROM tickets WHERE workspace_id = ?1 AND number = ?2', w.workspaceId, n))[0]!;
    expect(t.channel).toBe('email');
    expect(t.subject).toBe('Cannot log in');
    expect(await rows('SELECT * FROM attachments WHERE workspace_id = ?1 AND ticket_id = ?2', w.workspaceId, t.id)).toHaveLength(1);
    const ack = await rows<{ subject: string; body_text: string }>("SELECT * FROM outbox WHERE workspace_id = ?1 AND to_addr = 'erin@example.com'", w.workspaceId);
    expect(ack).toHaveLength(1);
    expect(ack[0]!.subject).toBe(`[#${n}] Cannot log in`);
    expect(ack[0]!.body_text).toContain('https://desk.test/p/');

    // Agent replies; the customer's mail client replies to our Message-ID.
    await w.browser.post(`/tickets/${n}/messages`, { kind: 'reply', body: 'Try resetting', status: 'pending' });
    const sent = (await rows<{ headers: string }>("SELECT headers FROM outbox WHERE workspace_id = ?1 AND to_addr = 'erin@example.com' ORDER BY created_at DESC LIMIT 1", w.workspaceId))[0]!;
    const ourId = (JSON.parse(sent.headers) as Record<string, string>)['Message-ID']!;
    // A colleague of Erin's may reply in-thread too.
    const r2 = await handleInbound(deps, {
      from: 'frank@example.com',
      to,
      raw: mime({ from: 'frank@example.com', to, subject: 'Re: something else', body: 'Still broken\n\nOn Mon, someone wrote:\n> Try resetting', messageId: '<m2@mail.example.com>', inReplyTo: ourId }),
    });
    expect(r2).toEqual({ action: 'appended', ticket: n });
    const msgs = await rows<{ body_text: string }>('SELECT body_text FROM messages WHERE workspace_id = ?1 AND ticket_id = ?2 ORDER BY created_at', w.workspaceId, t.id);
    expect(msgs.at(-1)!.body_text).toBe('Still broken');
    const status = (await rows<{ status: string }>('SELECT status FROM tickets WHERE workspace_id = ?1 AND id = ?2', w.workspaceId, t.id))[0]!;
    expect(status.status).toBe('open');

    // Same Message-ID delivered twice is ignored.
    const dup = await handleInbound(deps, { from: 'frank@example.com', to, raw: mime({ from: 'frank@example.com', to, subject: 'x', body: 'y', messageId: '<m2@mail.example.com>' }) });
    expect(dup.action).toBe('ignored');
  });

  it('threads by [#n] subject or plus-address only for the requester', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const r = await handleInbound(deps, { from: 'gina@example.com', to, raw: mime({ from: 'gina@example.com', to, subject: 'Refund', body: 'Please', messageId: '<g1@x.example>' }) });
    const n = r.ticket!;
    const bySubject = await handleInbound(deps, { from: 'gina@example.com', to, raw: mime({ from: 'gina@example.com', to, subject: `Re: [#${n}] Refund`, body: 'any news?', messageId: '<g2@x.example>' }) });
    expect(bySubject).toEqual({ action: 'appended', ticket: n });
    const plus = `${w.slug}+${n}@example.com`;
    const byPlus = await handleInbound(deps, { from: 'gina@example.com', to: plus, raw: mime({ from: 'gina@example.com', to: plus, subject: 'hello', body: 'again', messageId: '<g3@x.example>' }) });
    expect(byPlus).toEqual({ action: 'appended', ticket: n });
    // A stranger guessing the number gets a new ticket instead.
    const stranger = await handleInbound(deps, { from: 'mallory@example.com', to, raw: mime({ from: 'mallory@example.com', to, subject: `[#${n}] inject`, body: 'x', messageId: '<z1@x.example>' }) });
    expect(stranger.action).toBe('created');
    expect(stranger.ticket).not.toBe(n);
  });

  it('rejects unknown recipients and does not auto-reply to auto-replies', async () => {
    const r = await handleInbound(deps, { from: 'a@example.com', to: 'nobody-here@example.com', raw: mime({ from: 'a@example.com', to: 'x', subject: 's', body: 'b', messageId: '<r@x>' }) });
    expect(r.action).toBe('rejected');
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const auto = await handleInbound(deps, { from: 'ooo@example.com', to, raw: mime({ from: 'ooo@example.com', to, subject: 'Out of office', body: 'away', messageId: '<o@x>', extra: 'Auto-Submitted: auto-replied' }) });
    expect(auto.action).toBe('created');
    expect(await rows("SELECT * FROM outbox WHERE workspace_id = ?1 AND to_addr = 'ooo@example.com'", w.workspaceId)).toHaveLength(0);
  });

  it('raises mail marked important to high priority', async () => {
    const w = await makeWorkspace();
    const to = `${w.slug}@example.com`;
    const hi = await handleInbound(deps, { from: 'vip@example.com', to, raw: mime({ from: 'vip@example.com', to, subject: 'Help now', body: 'b', messageId: '<imp@x>', extra: 'Importance: High' }) });
    const xp = await handleInbound(deps, { from: 'xp@example.com', to, raw: mime({ from: 'xp@example.com', to, subject: 'Also', body: 'b', messageId: '<xp@x>', extra: 'X-Priority: 1 (Highest)' }) });
    const normal = await handleInbound(deps, { from: 'n@example.com', to, raw: mime({ from: 'n@example.com', to, subject: 'Calm', body: 'b', messageId: '<n@x>', extra: 'X-Priority: 3' }) });
    const prio = async (n: number | undefined) => (await rows<{ priority: string }>('SELECT priority FROM tickets WHERE workspace_id = ?1 AND number = ?2', w.workspaceId, n))[0]!.priority;
    expect(await prio(hi.ticket)).toBe('high');
    expect(await prio(xp.ticket)).toBe('high');
    expect(await prio(normal.ticket)).toBe('normal');
  });
});
