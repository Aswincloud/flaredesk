import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { scoped } from '../src/lib/db';
import type { WorkspaceRow } from '../src/lib/context';
import { addMessageOp, createTicketOp, listTicketsOp, updateTicketOp, type OpCtx } from '../src/lib/ticketops';
import { BASE, makeWorkspace } from './helpers';

async function setup(me: string | null) {
  const w = await makeWorkspace();
  const ws = scoped(env.DB, w.workspaceId);
  const workspace = (await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1'))!;
  const ctx: OpCtx = {
    deps: { env, waitUntil: () => {}, origin: BASE },
    ws,
    workspace,
    actor: { type: 'agent', id: w.userId, name: 'T' },
    me,
    origin: BASE,
  };
  return { w, ctx };
}

async function make(ctx: OpCtx, subject: string, extra: Record<string, unknown> = {}) {
  const r = await createTicketOp(ctx, { subject, body: 'hello', requester: { email: 'r@example.com' }, ...extra }, { attachments: true });
  if ('error' in r) throw new Error(r.error.message);
  return r.data as { number: number; assignee_id: string | null };
}

describe('ticketops', () => {
  it('updateTicketOp resolves assignee_id "me" to ctx.me', async () => {
    const { w, ctx } = await setup(null);
    const t = await make(ctx, 'A');
    const r = await updateTicketOp({ ...ctx, me: w.userId }, String(t.number), { assignee_id: 'me' });
    expect(r).toMatchObject({ data: { assignee_id: w.userId } });
  });

  it('updateTicketOp rejects "me" when ctx.me is null', async () => {
    const { ctx } = await setup(null);
    const t = await make(ctx, 'A');
    const r = await updateTicketOp(ctx, String(t.number), { assignee_id: 'me' });
    expect(r).toMatchObject({ error: { status: 422, code: 'validation_failed' } });
  });

  it('listTicketsOp assignee=me filters by ctx.me', async () => {
    const { w, ctx } = await setup(null);
    await make(ctx, 'Mine', { assignee_id: w.userId });
    await make(ctx, 'Other');
    const r = await listTicketsOp({ ...ctx, me: w.userId }, { assignee: 'me' });
    expect(r.data).toHaveLength(1);
  });

  it('addMessageOp refuses author requester when allowRequester is false', async () => {
    const { ctx } = await setup(null);
    const t = await make(ctx, 'A');
    const r = await addMessageOp(ctx, String(t.number), { body: 'hi', author: 'requester' }, { attachments: true, allowRequester: false });
    expect(r).toMatchObject({ error: { status: 422 } });
  });

  it('createTicketOp refuses attachments when not allowed', async () => {
    const { ctx } = await setup(null);
    const r = await createTicketOp(
      ctx,
      { subject: 'S', body: 'b', requester: { email: 'r@example.com' }, attachments: [{ filename: 'a.txt', content_base64: btoa('x') }] },
      { attachments: false },
    );
    expect(r).toMatchObject({ error: { status: 422 } });
  });
});
