import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { BASE, inviteAgent, makeWorkspace, type Browser } from './helpers';

async function connect(cookie: string, extra: Record<string, string> = {}) {
  const res = await exports.default.fetch(new Request(BASE + '/live', { headers: { Upgrade: 'websocket', Cookie: cookie, ...extra } }));
  expect(res.status).toBe(101);
  const sock = res.webSocket!;
  sock.accept();
  const inbox: { type: string; ticket: number; agents: { id: string; name: string; typing: boolean }[] }[] = [];
  const waiters: (() => void)[] = [];
  sock.addEventListener('message', (e) => {
    if (e.data === 'pong') return;
    inbox.push(JSON.parse(e.data as string));
    waiters.splice(0).forEach((f) => f());
  });
  const next = async (pred: (m: (typeof inbox)[number]) => boolean) => {
    for (let i = 0; i < 50; i++) {
      const hit = inbox.find(pred);
      if (hit) return hit;
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 100);
      });
    }
    throw new Error('no matching message');
  };
  return { sock, next, inbox };
}

const cookieOf = (b: Browser) => b.cookieHeader();

describe('agent collision detection', () => {
  it('shows who else is viewing or replying on a ticket, with server-side identity', async () => {
    const w = await makeWorkspace();
    const agent = await inviteAgent(w, 'presence-agent@example.com');
    const owner = await connect(cookieOf(w.browser));
    // A spoofed identity header from the browser must be ignored.
    const other = await connect(cookieOf(agent), { 'X-FD-User-Id': w.userId, 'X-FD-User-Name': 'Fake' });

    owner.sock.send(JSON.stringify({ type: 'presence', ticket: 7, typing: false }));
    await owner.next((m) => m.type === 'presence' && m.agents.length === 1);
    other.sock.send(JSON.stringify({ type: 'presence', ticket: 7, typing: true }));

    const seen = await owner.next((m) => m.type === 'presence' && m.agents.length === 2);
    const names = seen.agents.map((a) => a.name).sort();
    expect(names).toEqual(['Agent presence-agent@example.com', `Owner ${w.slug}`].sort());
    expect(seen.agents.find((a) => a.typing)?.name).toBe('Agent presence-agent@example.com');
    expect(seen.agents.some((a) => a.name === 'Fake')).toBe(false);

    // Leaving the ticket updates the others.
    other.sock.send(JSON.stringify({ type: 'presence', ticket: null }));
    const after = await owner.next((m) => m.type === 'presence' && m.agents.length === 1 && owner.inbox.indexOf(m) > owner.inbox.indexOf(seen));
    expect(after.agents[0]!.id).toBe(w.userId);

    // Junk is ignored without closing the socket.
    other.sock.send('{not json');
    other.sock.send('ping');
    owner.sock.close();
    other.sock.close();
  });

  it('never mixes workspaces', async () => {
    const a = await makeWorkspace();
    const b = await makeWorkspace();
    const sa = await connect(cookieOf(a.browser));
    const sb = await connect(cookieOf(b.browser));
    sa.sock.send(JSON.stringify({ type: 'presence', ticket: 1 }));
    sb.sock.send(JSON.stringify({ type: 'presence', ticket: 1 }));
    const mine = await sa.next((m) => m.type === 'presence');
    await sb.next((m) => m.type === 'presence');
    await new Promise((r) => setTimeout(r, 200));
    expect(mine.agents.map((x) => x.id)).toEqual([a.userId]);
    expect(sa.inbox.every((m) => m.agents.every((x) => x.id === a.userId))).toBe(true);
    sa.sock.close();
    sb.sock.close();
  });
});
