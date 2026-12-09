import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

// One instance per workspace (idFromName(workspaceId)). Agents' browsers hold
// hibernatable WebSockets here; the Worker calls `broadcast` after writes.
// Hibernation keeps idle connections free, which matters on the free tier.
export class WorkspaceHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answer keep-alive pings without waking the object from hibernation.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    // Identity comes from the Worker (which authenticated the session), never from the browser.
    const who: Presence = {
      userId: request.headers.get('X-FD-User-Id') ?? '',
      name: safeDecode(request.headers.get('X-FD-User-Name') ?? 'Agent').slice(0, 100),
      ticket: null,
      typing: false,
    };
    pair[1].serializeAttachment(who);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Agents currently on a ticket page, de-duplicated per user (several tabs count once). */
  private presenceFor(ticket: number): { id: string; name: string; typing: boolean }[] {
    const byUser = new Map<string, { id: string; name: string; typing: boolean }>();
    for (const ws of this.ctx.getWebSockets()) {
      const p = ws.deserializeAttachment() as Presence | null;
      if (!p || p.ticket !== ticket || !p.userId) continue;
      const prev = byUser.get(p.userId);
      byUser.set(p.userId, { id: p.userId, name: p.name, typing: (prev?.typing ?? false) || p.typing });
    }
    return [...byUser.values()];
  }

  private sendPresence(ticket: number | null): void {
    if (ticket === null) return;
    const msg = JSON.stringify({ type: 'presence', ticket, agents: this.presenceFor(ticket) });
    for (const ws of this.ctx.getWebSockets()) {
      const p = ws.deserializeAttachment() as Presence | null;
      if (p?.ticket !== ticket) continue;
      try {
        ws.send(msg);
      } catch {
        // gone
      }
    }
  }

  async broadcast(event: LiveEvent): Promise<number> {
    const msg = JSON.stringify(event);
    let sent = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
        sent++;
      } catch {
        // Socket already gone; the runtime cleans it up.
      }
    }
    return sent;
  }

  async connections(): Promise<number> {
    return this.ctx.getWebSockets().length;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === 'ping') {
      ws.send('pong');
      return;
    }
    // The only other client message: {"type":"presence","ticket":123|null,"typing":bool}.
    if (typeof message !== 'string' || message.length > 200) return;
    let m: { type?: unknown; ticket?: unknown; typing?: unknown };
    try {
      m = JSON.parse(message) as typeof m;
    } catch {
      return;
    }
    if (m.type !== 'presence') return;
    const p = ws.deserializeAttachment() as Presence | null;
    if (!p) return;
    const ticket = typeof m.ticket === 'number' && Number.isSafeInteger(m.ticket) && m.ticket > 0 ? m.ticket : null;
    const before = p.ticket;
    ws.serializeAttachment({ ...p, ticket, typing: ticket !== null && m.typing === true });
    if (before !== ticket) this.sendPresence(before);
    this.sendPresence(ticket);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    // Network drops and sleeping laptops end here, not in webSocketClose.
    await this.webSocketClose(ws, 1011);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const p = ws.deserializeAttachment() as Presence | null;
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {
      // already closed
    }
    // Tell the others this agent left the ticket. The closing socket may still
    // be listed for a moment, so mark it as off-ticket first.
    if (p?.ticket) {
      try {
        ws.serializeAttachment({ ...p, ticket: null, typing: false });
      } catch {
        // closed sockets may refuse; presenceFor skips them anyway once gone
      }
      this.sendPresence(p.ticket);
    }
  }
}

/** Header values are ASCII, so the Worker sends the name URI-encoded. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return 'Agent';
  }
}

interface Presence {
  userId: string;
  name: string;
  ticket: number | null;
  typing: boolean;
}

export interface LiveEvent {
  type: 'ticket.created' | 'ticket.updated' | 'message.created';
  ticket: number;
}

export async function publish(env: Env, workspaceId: string, event: LiveEvent): Promise<void> {
  try {
    const stub = env.HUB.get(env.HUB.idFromName(workspaceId));
    await stub.broadcast(event);
  } catch (err) {
    // Live updates are best-effort; the UI also polls.
    console.warn('live publish failed', err);
  }
}
