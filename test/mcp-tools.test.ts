import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApiKey, type KeyScope } from '../src/lib/apikeys';
import { scoped } from '../src/lib/db';
import { mcpRpc, mcpSetup } from './mcp-helpers';

const DAY_MS = 24 * 60 * 60 * 1000;
const TEAM_READ_TOOLS = ['get_ticket', 'list_groups', 'list_members', 'search_tickets'];
const DIRECTORY_TOOLS = ['get_article', 'get_contact', 'list_articles', 'search_contacts'];
const READ_TOOLS = [...TEAM_READ_TOOLS, ...DIRECTORY_TOOLS].sort();
const ALL_TOOLS = [...READ_TOOLS, 'add_internal_note', 'create_ticket', 'reply_to_requester', 'update_ticket'].sort();

/** Calls a tool and returns the JSON-RPC result, failing on transport or protocol errors. */
async function tool(key: string, name: string, args: unknown = {}): Promise<any> {
  const r = await mcpRpc(key, 'tools/call', { name, arguments: args });
  expect(r.status, name).toBe(200);
  expect(r.json.error, name).toBeUndefined();
  return r.json.result;
}

/** A second MCP key in the same workspace, for a given member and scope. */
async function extraKey(workspaceId: string, userId: string, scope: KeyScope): Promise<string> {
  const { key } = await createApiKey(scoped(env.DB, workspaceId), `extra ${scope}`, userId, { scope, kind: 'mcp', userId, expiresAt: Date.now() + DAY_MS });
  return key;
}

async function newTicket(key: string, email = 'mia@example.com', subject = 'Printer on fire'): Promise<number> {
  const r = await tool(key, 'create_ticket', { subject, body: 'Please help', requester_email: email });
  expect(r.isError, r.content?.[0]?.text).toBeUndefined();
  return r.structuredContent.number;
}

async function messageCount(workspaceId: string, number: number): Promise<{ all: number; contact: number }> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(m.author_type = 'contact'), 0) AS c FROM messages m JOIN tickets t ON t.id = m.ticket_id AND t.workspace_id = m.workspace_id
     WHERE m.workspace_id = ?1 AND t.number = ?2`,
  )
    .bind(workspaceId, number)
    .first<{ n: number; c: number }>();
  return { all: row!.n, contact: row!.c };
}

async function outboxCount(workspaceId: string, to: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2').bind(workspaceId, to).first<{ n: number }>();
  return row!.n;
}

describe('MCP tools', () => {
  it('tools/list: read key has only read tools; collaborator gets ticket/team reads + add_internal_note; agent read_write has all 12', async () => {
    const names = async (key: string) => ((await mcpRpc(key, 'tools/list')).json.result.tools as { name: string }[]).map((t) => t.name).sort();
    const agent = await mcpSetup('agent');
    expect(await names(agent.key)).toEqual(ALL_TOOLS);
    expect(await names(await extraKey(agent.w.workspaceId, agent.userId, 'read'))).toEqual(READ_TOOLS);
    const collab = await mcpSetup('collaborator');
    expect(await names(collab.key)).toEqual([...TEAM_READ_TOOLS, 'add_internal_note'].sort());
    expect(await names(await extraKey(collab.w.workspaceId, collab.userId, 'read'))).toEqual([...TEAM_READ_TOOLS].sort());

    const tools = (await mcpRpc(agent.key, 'tools/list')).json.result.tools as any[];
    for (const t of tools) {
      // Internal fields never leak to the client.
      expect(Object.keys(t).sort(), t.name).toEqual(['annotations', 'description', 'inputSchema', 'name', 'title']);
      expect(t.inputSchema.type).toBe('object');
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect(t.annotations.readOnlyHint).toBe(READ_TOOLS.includes(t.name));
      // No tool can post as the requester or carry files.
      expect(Object.keys(t.inputSchema.properties ?? {}), t.name).not.toContain('author');
      expect(Object.keys(t.inputSchema.properties ?? {}), t.name).not.toContain('attachments');
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName['reply_to_requester']).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(byName['create_ticket']).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(byName['add_internal_note']).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(byName['update_ticket']).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });

  it('write tool with read key is refused even when called directly', async () => {
    const { w, key, userId } = await mcpSetup('agent');
    const n = await newTicket(key);
    const read = await extraKey(w.workspaceId, userId, 'read');
    const before = await messageCount(w.workspaceId, n);
    const mailBefore = await outboxCount(w.workspaceId, 'mia@example.com');
    const cases: [string, Record<string, unknown>][] = [
      ['reply_to_requester', { number: n, body: 'hi' }],
      ['add_internal_note', { number: n, body: 'hi' }],
      ['update_ticket', { number: n, status: 'solved' }],
      ['create_ticket', { subject: 's', body: 'b', requester_email: 'x@example.com' }],
    ];
    for (const [name, args] of cases) {
      const r = await tool(read, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text).toBe(`This key cannot use ${name}.`);
      expect(r.structuredContent).toBeUndefined();
    }
    expect(await messageCount(w.workspaceId, n)).toEqual(before);
    expect(await outboxCount(w.workspaceId, 'mia@example.com')).toBe(mailBefore);
    expect((await tool(key, 'get_ticket', { number: n })).structuredContent.status).toBe('new');
    const tickets = await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1').bind(w.workspaceId).first<{ n: number }>();
    expect(tickets!.n).toBe(1);
  });

  describe('reply parity with the browser', () => {
    const SIG = 'Dana\nSupport team';
    const setSignature = (userId: string, workspaceId: string, sig: string) =>
      env.DB.prepare('UPDATE users SET signature = ?3 WHERE workspace_id = ?1 AND id = ?2').bind(workspaceId, userId, sig).run();
    const lastMessage = (workspaceId: string, number: number) =>
      env.DB.prepare(
        'SELECT m.body_text AS body, m.public AS pub FROM messages m JOIN tickets t ON t.id = m.ticket_id AND t.workspace_id = m.workspace_id WHERE m.workspace_id = ?1 AND t.number = ?2 ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1',
      )
        .bind(workspaceId, number)
        .first<{ body: string; pub: number }>();
    const assigneeOf = async (key: string, n: number) => (await tool(key, 'get_ticket', { number: n })).structuredContent.assignee_id;

    it('reply_to_requester appends the member signature to the stored message and the mail', async () => {
      const { w, key, userId } = await mcpSetup();
      await setSignature(userId, w.workspaceId, SIG);
      const n = await newTicket(key, 'sig@example.com');
      const r = await tool(key, 'reply_to_requester', { number: n, body: 'On it.' });
      expect(r.isError, r.content?.[0]?.text).toBeUndefined();
      expect((await lastMessage(w.workspaceId, n))!.body).toBe(`On it.\n\n${SIG}`);
      const mail = await env.DB.prepare('SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2').bind(w.workspaceId, 'sig@example.com').all<{ body_text: string }>();
      expect(mail.results.some((m) => m.body_text.includes('Support team'))).toBe(true);
    });

    it('does not repeat a signature already in the body', async () => {
      const { w, key, userId } = await mcpSetup();
      await setSignature(userId, w.workspaceId, SIG);
      const n = await newTicket(key);
      await tool(key, 'reply_to_requester', { number: n, body: `Hi\n\n${SIG}` });
      expect((await lastMessage(w.workspaceId, n))!.body).toBe(`Hi\n\n${SIG}`);
    });

    it('rejects empty and whitespace-only replies before signing', async () => {
      const { w, key, userId } = await mcpSetup();
      await setSignature(userId, w.workspaceId, SIG);
      const n = await newTicket(key, 'empty@example.com');
      const before = await messageCount(w.workspaceId, n);
      const mailBefore = await outboxCount(w.workspaceId, 'empty@example.com');
      for (const body of ['', '   ']) {
        const r = await tool(key, 'reply_to_requester', { number: n, body });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toBe('body is required');
      }
      expect(await messageCount(w.workspaceId, n)).toEqual(before);
      expect(await outboxCount(w.workspaceId, 'empty@example.com')).toBe(mailBefore);
    });

    it('accepts a body of exactly MAX_BODY characters despite the signature', async () => {
      const { w, key, userId } = await mcpSetup();
      await setSignature(userId, w.workspaceId, SIG);
      const n = await newTicket(key);
      const r = await tool(key, 'reply_to_requester', { number: n, body: 'a'.repeat(100_000) });
      expect(r.isError, r.content?.[0]?.text).toBeUndefined();
      expect((await lastMessage(w.workspaceId, n))!.body).toHaveLength(100_000);
    });

    it('add_internal_note never gets the signature', async () => {
      const { w, key, userId } = await mcpSetup();
      await setSignature(userId, w.workspaceId, SIG);
      const n = await newTicket(key);
      await tool(key, 'add_internal_note', { number: n, body: 'private' });
      expect((await lastMessage(w.workspaceId, n))!.body).toBe('private');
    });

    it('assign-on-reply assigns an unassigned ticket to the key owner', async () => {
      const { w, key, userId } = await mcpSetup();
      await env.DB.prepare('UPDATE workspaces SET assign_on_reply = 1 WHERE id = ?1').bind(w.workspaceId).run();
      const n = await newTicket(key);
      expect(await assigneeOf(key, n)).toBeNull();
      await tool(key, 'reply_to_requester', { number: n, body: 'Mine.' });
      expect(await assigneeOf(key, n)).toBe(userId);
    });

    it('assign-on-reply keeps an existing assignee and ignores notes', async () => {
      const { w, key, userId } = await mcpSetup();
      await env.DB.prepare('UPDATE workspaces SET assign_on_reply = 1 WHERE id = ?1').bind(w.workspaceId).run();
      const n = await newTicket(key);
      await tool(key, 'add_internal_note', { number: n, body: 'note' });
      expect(await assigneeOf(key, n)).toBeNull();
      const other = await extraKey(w.workspaceId, userId, 'read_write');
      await tool(other, 'update_ticket', { number: n, assignee_id: 'me' });
      expect(await assigneeOf(key, n)).toBe(userId);
    });

    it('without assign-on-reply the ticket stays unassigned', async () => {
      const { key } = await mcpSetup();
      const n = await newTicket(key);
      await tool(key, 'reply_to_requester', { number: n, body: 'Hello.' });
      expect(await assigneeOf(key, n)).toBeNull();
    });
  });

  it('list_members omits emails for collaborators, as the UI does', async () => {
    const { w, key } = await mcpSetup('collaborator');
    const members = (await tool(key, 'list_members')).structuredContent.data;
    expect(members.length).toBeGreaterThan(0);
    for (const m of members) expect(m).not.toHaveProperty('email');
    const owner = await extraKey(w.workspaceId, w.userId, 'read');
    const full = (await tool(owner, 'list_members')).structuredContent.data;
    expect(full[0]).toHaveProperty('email');
  });

  it('collaborator can add a note but not reply or update', async () => {
    const { w, key } = await mcpSetup('collaborator');
    const owner = await extraKey(w.workspaceId, w.userId, 'read_write');
    const n = await newTicket(owner);
    const before = await messageCount(w.workspaceId, n);
    const mailBefore = await outboxCount(w.workspaceId, 'mia@example.com');

    const reply = await tool(key, 'reply_to_requester', { number: n, body: 'public answer' });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toBe('This key cannot use reply_to_requester.');
    const upd = await tool(key, 'update_ticket', { number: n, status: 'solved' });
    expect(upd.isError).toBe(true);
    expect(upd.content[0].text).toBe('This key cannot use update_ticket.');
    expect(await messageCount(w.workspaceId, n)).toEqual(before);
    expect(await outboxCount(w.workspaceId, 'mia@example.com')).toBe(mailBefore);
    expect((await tool(owner, 'get_ticket', { number: n })).structuredContent.status).toBe('new');

    const note = await tool(key, 'add_internal_note', { number: n, body: 'looked into it' });
    expect(note.isError).toBeUndefined();
    expect(note.structuredContent).toMatchObject({ public: false, author_type: 'agent', body: 'looked into it' });
    expect(await messageCount(w.workspaceId, n)).toEqual({ all: before.all + 1, contact: before.contact });

    // Contacts and the knowledge base are closed to collaborators in the UI, so here too.
    const contactId = (await env.DB.prepare('SELECT id FROM contacts WHERE workspace_id = ?1 LIMIT 1').bind(w.workspaceId).first<{ id: string }>())!.id;
    const cases: [string, Record<string, unknown>][] = [
      ['search_contacts', { q: 'mia' }],
      ['get_contact', { id: contactId }],
      ['list_articles', {}],
      ['get_article', { id: 'x' }],
    ];
    for (const [name, args] of cases) {
      const r = await tool(key, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text).toBe(`This key cannot use ${name}.`);
      expect(r.structuredContent).toBeUndefined();
    }
  });

  it('create_ticket then get_ticket round trip; structuredContent.number matches', async () => {
    const { key } = await mcpSetup();
    const created = await tool(key, 'create_ticket', {
      subject: 'Login broken',
      body: 'Cannot sign in',
      requester_email: 'Ann@Example.com',
      requester_name: 'Ann',
      priority: 'high',
      tags: ['Login'],
    });
    expect(created.isError).toBeUndefined();
    expect(created.structuredContent).toMatchObject({ subject: 'Login broken', priority: 'high', tags: ['login'], requester: { email: 'ann@example.com', name: 'Ann' } });
    expect(JSON.parse(created.content[0].text)).toEqual(created.structuredContent);
    const got = await tool(key, 'get_ticket', { number: created.structuredContent.number });
    expect(got.structuredContent.number).toBe(created.structuredContent.number);
    expect(got.structuredContent.messages).toHaveLength(1);
    expect(got.structuredContent.messages[0].body).toBe('Cannot sign in');
  });

  it('create_ticket credits the first message to the key owner, never the requester', async () => {
    const { w, key, userId } = await mcpSetup('agent');
    const name = (await env.DB.prepare('SELECT name FROM users WHERE workspace_id = ?1 AND id = ?2').bind(w.workspaceId, userId).first<{ name: string }>())!.name;
    const n = await newTicket(key, 'olga@example.com');
    const got = await tool(key, 'get_ticket', { number: n });
    expect(got.structuredContent.messages[0]).toMatchObject({ author_type: 'agent', author_name: name });
    const row = await env.DB.prepare(
      'SELECT m.author_type, m.author_id, t.requester_verified FROM messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.workspace_id = ?1 AND t.number = ?2',
    )
      .bind(w.workspaceId, n)
      .first<{ author_type: string; author_id: string; requester_verified: number }>();
    expect(row).toEqual({ author_type: 'agent', author_id: userId, requester_verified: 1 });

    // No write tool can produce a requester message.
    await tool(key, 'reply_to_requester', { number: n, body: 'reply' });
    await tool(key, 'add_internal_note', { number: n, body: 'note' });
    await tool(key, 'update_ticket', { number: n, status: 'pending' });
    await newTicket(key, 'olga@example.com', 'Second');
    const contact = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ?1 AND author_type = 'contact'").bind(w.workspaceId).first<{ n: number }>();
    expect(contact!.n).toBe(0);
  });

  it('reply_to_requester writes a public agent message and queues mail in Outbox', async () => {
    const { w, key } = await mcpSetup();
    const n = await newTicket(key, 'rita@example.com');
    expect(await outboxCount(w.workspaceId, 'rita@example.com')).toBe(0);
    const r = await tool(key, 'reply_to_requester', { number: n, body: 'We are on it' });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ public: true, author_type: 'agent', body: 'We are on it' });
    const mail = await env.DB.prepare('SELECT body_text FROM outbox WHERE workspace_id = ?1 AND to_addr = ?2').bind(w.workspaceId, 'rita@example.com').all<{ body_text: string }>();
    expect(mail.results).toHaveLength(1);
    expect(mail.results[0]!.body_text).toContain('We are on it');
  });

  it('add_internal_note is private and sends no mail to the requester', async () => {
    const { w, key } = await mcpSetup();
    const n = await newTicket(key, 'nora@example.com');
    const r = await tool(key, 'add_internal_note', { number: n, body: 'customer is VIP' });
    expect(r.structuredContent).toMatchObject({ public: false, author_type: 'agent' });
    expect(await outboxCount(w.workspaceId, 'nora@example.com')).toBe(0);
  });

  it('member becomes a follower after replying; activity shows "<name> via MCP"; message author_name is the plain name', async () => {
    const { w, key, userId } = await mcpSetup('agent');
    const owner = await extraKey(w.workspaceId, w.userId, 'read_write');
    const n = await newTicket(owner);
    const name = (await env.DB.prepare('SELECT name FROM users WHERE workspace_id = ?1 AND id = ?2').bind(w.workspaceId, userId).first<{ name: string }>())!.name;
    const r = await tool(key, 'reply_to_requester', { number: n, body: 'Done' });
    expect(r.structuredContent.author_name).toBe(name);
    const authorId = await env.DB.prepare('SELECT author_id FROM messages WHERE workspace_id = ?1 AND id = ?2').bind(w.workspaceId, r.structuredContent.id).first<{ author_id: string }>();
    expect(authorId!.author_id).toBe(userId);
    const ticketId = (await env.DB.prepare('SELECT id FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(w.workspaceId, n).first<{ id: string }>())!.id;
    const follower = await env.DB.prepare('SELECT 1 AS x FROM ticket_followers WHERE workspace_id = ?1 AND ticket_id = ?2 AND user_id = ?3')
      .bind(w.workspaceId, ticketId, userId)
      .first();
    expect(follower).not.toBeNull();
    await tool(key, 'update_ticket', { number: n, priority: 'urgent' });
    const audit = await env.DB.prepare('SELECT actor_name FROM audit_log WHERE workspace_id = ?1 AND ticket_id = ?2 AND actor_id = ?3')
      .bind(w.workspaceId, ticketId, userId)
      .all<{ actor_name: string }>();
    expect(audit.results.length).toBeGreaterThan(0);
    for (const a of audit.results) expect(a.actor_name).toBe(`${name} via MCP`);
    const page = await (await w.browser.get(`/tickets/${n}`)).text();
    expect(page).toContain(`${name} via MCP`);
  });

  it('search_tickets assignee "me" and update_ticket assignee_id "me" use the key owner', async () => {
    const { key, userId } = await mcpSetup('agent');
    const mine = await newTicket(key, 'a@example.com', 'Mine');
    const other = await newTicket(key, 'b@example.com', 'Not mine');
    const upd = await tool(key, 'update_ticket', { number: mine, assignee_id: 'me' });
    expect(upd.structuredContent.assignee_id).toBe(userId);
    const me = await tool(key, 'search_tickets', { assignee: 'me' });
    expect(me.structuredContent.data.map((t: any) => t.number)).toEqual([mine]);
    const none = await tool(key, 'search_tickets', { assignee: 'unassigned', per_page: 10, page: 1 });
    expect(none.structuredContent.data.map((t: any) => t.number)).toEqual([other]);
    expect(none.structuredContent).toMatchObject({ page: 1, per_page: 10, has_more: false });
    const unassign = await tool(key, 'update_ticket', { number: mine, assignee_id: null });
    expect(unassign.structuredContent.assignee_id).toBeNull();
  });

  it('validation: number "abc", missing body, unknown property, per_page 500 -> isError with message, HTTP 200', async () => {
    const { w, key } = await mcpSetup();
    const n = await newTicket(key);
    const before = await messageCount(w.workspaceId, n);
    const cases: [string, unknown, string][] = [
      ['get_ticket', { number: 'abc' }, 'number must be an integer'],
      ['get_ticket', { number: 0 }, 'number must be at least 1'],
      ['get_ticket', {}, 'number must be provided'],
      ['add_internal_note', { number: n }, 'body must be provided'],
      ['add_internal_note', { number: n, body: 'x', public: true }, 'public must be one of the declared arguments'],
      // The requester can never be impersonated: `author` is not an argument.
      ['reply_to_requester', { number: n, body: 'x', author: 'requester' }, 'author must be one of the declared arguments'],
      ['create_ticket', { subject: 's', body: 'b', requester_email: 'x@example.com', attachments: [] }, 'attachments must be one of the declared arguments'],
      ['search_tickets', { per_page: 500 }, 'per_page must be at most 100'],
      ['search_tickets', { status: 'bogus' }, 'status must be one of'],
      ['update_ticket', { number: n, tags: ['ok', 3] }, 'tags[1] must be a string'],
      ['update_ticket', { number: n, assignee_id: 5 }, 'assignee_id must be a string or null'],
      ['list_articles', { published: 'yes' }, 'published must be a boolean'],
      ['list_members', 'nope', 'arguments must be an object'],
      // Names that live on Object.prototype are still unknown arguments.
      ['get_ticket', { number: n, constructor: 'x' }, 'constructor must be one of the declared arguments'],
      ['get_ticket', { number: n, toString: 'x' }, 'toString must be one of the declared arguments'],
      ['update_ticket', { number: n, hasOwnProperty: 'x' }, 'hasOwnProperty must be one of the declared arguments'],
    ];
    for (const [name, args, message] of cases) {
      const r = await mcpRpc(key, 'tools/call', { name, arguments: args });
      expect(r.status, name).toBe(200);
      expect(r.json.result?.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(r.json.result.content[0].text).toContain(message);
    }
    // `__proto__` only survives as an own key when sent as raw JSON text.
    const rawBody = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"update_ticket","arguments":{"number":${n},"__proto__":{"x":1}}}}`;
    const proto = await mcpRpc(key, 'tools/call', undefined, { rawBody });
    expect(proto.status).toBe(200);
    expect(proto.json.result.isError).toBe(true);
    expect(proto.json.result.content[0].text).toContain('__proto__ must be one of the declared arguments');
    expect(await messageCount(w.workspaceId, n)).toEqual(before);
  });

  it('update_ticket bad status -> isError with REST message', async () => {
    const { key } = await mcpSetup();
    const n = await newTicket(key);
    // Pass schema validation by an allowed type, fail in the shared operation.
    const r = await tool(key, 'update_ticket', { number: n, group_id: 'not-a-group' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe('group_id is not a group of this workspace');
    const bad = await tool(key, 'update_ticket', { number: n, status: 'bogus' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('status must be one of new, open, pending, on_hold, solved, closed');
    const missing = await tool(key, 'update_ticket', { number: 999999, status: 'open' });
    expect(missing.content[0].text).toBe('No such ticket.');
  });

  it('get_ticket of another workspace -> isError "No such ticket."', async () => {
    const a = await mcpSetup();
    const b = await mcpSetup();
    const n = await newTicket(a.key, 'secret@example.com', 'Secret A');
    const inB = await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND number = ?2').bind(b.w.workspaceId, n).first<{ n: number }>();
    expect(inB!.n).toBe(0);
    const r = await tool(b.key, 'get_ticket', { number: n });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe('No such ticket.');
    const note = await tool(b.key, 'add_internal_note', { number: n, body: 'x' });
    expect(note.content[0].text).toBe('No such ticket.');
    const search = await tool(b.key, 'search_tickets', { q: 'Secret A' });
    expect(search.structuredContent.data).toEqual([]);
    const contacts = await tool(b.key, 'search_contacts', { q: 'secret@' });
    expect(contacts.structuredContent.data).toEqual([]);
  });

  it('team, contact and article tools return REST shapes', async () => {
    const { w, key, userId } = await mcpSetup();
    const n = await newTicket(key, 'carl@example.com');
    const members = await tool(key, 'list_members');
    expect(members.structuredContent.data.map((m: any) => m.id)).toContain(userId);
    const groups = await tool(key, 'list_groups');
    expect(Array.isArray(groups.structuredContent.data)).toBe(true);
    const contacts = await tool(key, 'search_contacts', { q: 'carl' });
    expect(contacts.structuredContent.data).toHaveLength(1);
    const contact = await tool(key, 'get_contact', { id: contacts.structuredContent.data[0].id });
    expect(contact.structuredContent.tickets.map((t: any) => t.number)).toEqual([n]);
    expect((await tool(key, 'get_contact', { id: 'nope' })).content[0].text).toBe('Contact not found.');

    const t = Date.now();
    await env.DB.prepare(
      "INSERT INTO articles (id, workspace_id, slug, title, body, category, published, created_at, updated_at) VALUES (?1, ?2, 'reset-password', 'Reset password', 'Click reset.', NULL, 1, ?3, ?3)",
    )
      .bind(crypto.randomUUID(), w.workspaceId, t)
      .run();
    const articles = await tool(key, 'list_articles', { published: true });
    expect(articles.structuredContent.data.map((a: any) => a.slug)).toEqual(['reset-password']);
    const art = await tool(key, 'get_article', { id: 'reset-password' });
    expect(art.structuredContent).toMatchObject({ title: 'Reset password', body_markdown: 'Click reset.', url: `https://desk.test/w/${w.slug}/kb/reset-password` });
  });

  it('unknown tool -> -32602', async () => {
    const { key } = await mcpSetup();
    for (const name of ['nope', 42]) {
      const r = await mcpRpc(key, 'tools/call', { name, arguments: {} });
      expect(r.json.error.code).toBe(-32602);
      expect(r.json.error.message).toContain('Unknown tool');
    }
  });

  it('every /api/mcp response is Cache-Control: no-store', async () => {
    const { key } = await mcpSetup();
    const responses = [
      await mcpRpc(key, 'tools/list'),
      await mcpRpc('', 'ping'),
      await mcpRpc(key, 'ping', undefined, { rawBody: '{bad' }),
      await mcpRpc(key, 'ping', undefined, { httpMethod: 'GET' }),
      await mcpRpc(key, 'notifications/initialized', undefined, { id: null }),
    ];
    for (const r of responses) expect(r.headers.get('Cache-Control'), String(r.status)).toBe('no-store');
  });

  it('a key whose user belongs to another workspace -> 401', async () => {
    const a = await mcpSetup();
    const b = await mcpSetup();
    const { key } = await createApiKey(scoped(env.DB, a.w.workspaceId), 'cross', b.userId, { kind: 'mcp', userId: b.userId, expiresAt: Date.now() + DAY_MS });
    const r = await mcpRpc(key, 'tools/list');
    expect(r.status).toBe(401);
  });

  it('last_used_at is written only when null or older than 60 seconds', async () => {
    const { w, key } = await mcpSetup();
    const id = (await env.DB.prepare("SELECT id FROM api_keys WHERE workspace_id = ?1 AND kind = 'mcp'").bind(w.workspaceId).first<{ id: string }>())!.id;
    const lastUsed = async () =>
      (await env.DB.prepare('SELECT last_used_at FROM api_keys WHERE workspace_id = ?1 AND id = ?2').bind(w.workspaceId, id).first<{ last_used_at: number | null }>())!.last_used_at;
    const set = (v: number) => env.DB.prepare('UPDATE api_keys SET last_used_at = ?3 WHERE workspace_id = ?1 AND id = ?2').bind(w.workspaceId, id, v).run();
    expect(await lastUsed()).toBeNull();
    await mcpRpc(key, 'ping');
    expect(await lastUsed()).toBeTypeOf('number');
    const recent = Date.now() - 10_000;
    await set(recent);
    await mcpRpc(key, 'ping');
    expect(await lastUsed()).toBe(recent);
    const old = Date.now() - 120_000;
    await set(old);
    await mcpRpc(key, 'ping');
    expect(await lastUsed()).toBeGreaterThan(old + 60_000);
  });
});
