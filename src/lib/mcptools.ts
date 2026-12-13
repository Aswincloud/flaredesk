import type { Deps } from './context';
import type { McpCaller, McpPerm } from './mcpauth';
import { MAX_BODY, PRIORITIES, STATUSES, updateTicket, withSignature } from './tickets';
import {
  addMessageOp,
  createTicketOp,
  getArticleOp,
  getContactOp,
  getTicketOp,
  listArticlesOp,
  listGroupsOp,
  listMembersOp,
  listTicketsOp,
  searchContactsOp,
  ticketByNumber,
  updateTicketOp,
  type OpCtx,
  type OpResult,
} from './ticketops';

// MCP tools: what `tools/list` advertises and `tools/call` runs. Each tool
// declares the permission it needs, so a caller only ever sees (and can only
// call) what its key scope and current role allow. Tools are thin wrappers
// over the REST operations in ticketops.ts, so both transports enforce the
// same rules and return the same shapes.

/** The JSON Schema subset tools declare and validateArgs checks. */
export interface JsonSchema {
  type?: JsonType | JsonType[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: readonly unknown[];
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean;
}
type JsonType = 'object' | 'string' | 'integer' | 'boolean' | 'array' | 'null';
export type JsonSchemaObject = JsonSchema & { type: 'object' };

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchemaObject;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean };
  /** Permission the caller needs; never sent to the client. */
  needs: McpPerm;
  /** Runs with arguments already validated against inputSchema; never sent to the client. */
  run(ctx: OpCtx, args: Record<string, unknown>): Promise<OpResult<unknown>>;
}

/** A tool as `tools/list` returns it. */
export type ListedTool = Omit<ToolDef, 'needs' | 'run'>;

/** A `tools/call` result. Domain errors are results with `isError`, not JSON-RPC errors. */
export interface ToolResult {
  content: [{ type: 'text'; text: string }];
  structuredContent?: unknown;
  isError?: boolean;
}

const TYPE_NAMES: Record<JsonType, string> = {
  object: 'an object',
  string: 'a string',
  integer: 'an integer',
  boolean: 'a boolean',
  array: 'an array',
  null: 'null',
};

function hasType(v: unknown, t: JsonType): boolean {
  switch (t) {
    case 'object':
      return !!v && typeof v === 'object' && !Array.isArray(v);
    case 'string':
      return typeof v === 'string';
    case 'integer':
      return Number.isInteger(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'array':
      return Array.isArray(v);
    case 'null':
      return v === null;
  }
}

function check(schema: JsonSchema, v: unknown, path: string): string | null {
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length && !types.some((t) => hasType(v, t))) return `${path} must be ${types.map((t) => TYPE_NAMES[t]).join(' or ')}`;
  // null passes the type check only where it is allowed, and has nothing more to check.
  if (v === null) return null;
  if (schema.enum && !schema.enum.includes(v)) return `${path} must be one of ${schema.enum.join(', ')}`;
  if (typeof v === 'number' && schema.minimum !== undefined && v < schema.minimum) return `${path} must be at least ${schema.minimum}`;
  if (typeof v === 'number' && schema.maximum !== undefined && v > schema.maximum) return `${path} must be at most ${schema.maximum}`;
  if (Array.isArray(v) && schema.items) {
    for (const [i, item] of v.entries()) {
      const err = check(schema.items, item, `${path}[${i}]`);
      if (err) return err;
    }
  }
  if (hasType(v, 'object') && schema.properties) {
    const obj = v as Record<string, unknown>;
    // Paths of top-level arguments are bare names: that is what the client sent.
    const at = (k: string) => (path === 'arguments' ? k : `${path}.${k}`);
    // Own keys only: a plain lookup would find `constructor`, `toString` and the like on
    // Object.prototype and wave them through as declared arguments.
    for (const k of schema.required ?? []) if (!Object.hasOwn(obj, k) || obj[k] === undefined) return `${at(k)} must be provided`;
    for (const [k, val] of Object.entries(obj)) {
      const prop = Object.hasOwn(schema.properties, k) ? schema.properties[k] : undefined;
      if (!prop) {
        if (schema.additionalProperties === false) return `${at(k)} must be one of the declared arguments: ${Object.keys(schema.properties).join(', ')}`;
        continue;
      }
      const err = check(prop, val, at(k));
      if (err) return err;
    }
  }
  return null;
}

/** Checks arguments against a tool's schema; returns the first problem as `"<path> must be ..."`, or null. */
export function validateArgs(schema: JsonSchemaObject, args: unknown): string | null {
  return check(schema, args, 'arguments');
}

const NUMBER: JsonSchema = { type: 'integer', minimum: 1, description: 'Ticket number, as shown in the UI (#42 -> 42).' };
const PAGE: JsonSchema = { type: 'integer', minimum: 1, maximum: 1000, description: 'Page number, from 1.' };
const PER_PAGE: JsonSchema = { type: 'integer', minimum: 1, maximum: 100, description: 'Results per page (default 25).' };
const TAGS: JsonSchema = { type: 'array', items: { type: 'string' }, description: 'Tags; lowercased, at most 20.' };
const FIELDS: JsonSchema = { type: 'object', description: 'Custom field values keyed by field key.' };

const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchemaObject => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

/** Integers and booleans go to the shared operations as the query strings REST would pass. */
const str = (v: unknown) => (v === undefined ? undefined : String(v));
const ok = <T>(data: T): OpResult<T> => ({ data });

const TOOLS: ToolDef[] = [
  {
    name: 'search_tickets',
    title: 'Search tickets',
    description:
      'Lists tickets, newest activity first by default. Filters combine. `q` searches subject, messages and requester, and accepts operators such as `from:alice@example.com` or `is:overdue`. Returns ticket summaries without messages; use get_ticket for the conversation.',
    inputSchema: obj({
      status: { type: 'string', enum: [...STATUSES, 'active', 'all'], description: '`active` (default) means not solved or closed.' },
      assignee: { type: 'string', description: 'A member id (see list_members), `me` or `unassigned`.' },
      priority: { type: 'string', enum: PRIORITIES },
      tag: { type: 'string' },
      q: { type: 'string', description: 'Free text search, max 200 characters.' },
      sort: { type: 'string', enum: ['updated', 'created', 'number', 'priority', 'due'] },
      page: PAGE,
      per_page: PER_PAGE,
    }),
    annotations: READ_ONLY,
    needs: 'read',
    run: async (ctx, a) => {
      const assignee = a['assignee'] === 'unassigned' ? 'none' : str(a['assignee']);
      const q = { status: str(a['status']), assignee, priority: str(a['priority']), tag: str(a['tag']), q: str(a['q']), sort: str(a['sort']), page: str(a['page']), per_page: str(a['per_page']) };
      return ok(await listTicketsOp(ctx, q));
    },
  },
  {
    name: 'get_ticket',
    title: 'Get ticket',
    description: 'One ticket with its requester, custom fields and every message (public replies and internal notes), with attachment metadata.',
    inputSchema: obj({ number: NUMBER }, ['number']),
    annotations: READ_ONLY,
    needs: 'read',
    run: (ctx, a) => getTicketOp(ctx, String(a['number'])),
  },
  {
    name: 'list_members',
    title: 'List members',
    description: 'Team members with id, name, email (not shown to collaborators), role and away status. Use an id as assignee_id.',
    inputSchema: obj({}),
    annotations: READ_ONLY,
    needs: 'read',
    run: async (ctx) => ok({ data: await listMembersOp(ctx) }),
  },
  {
    name: 'list_groups',
    title: 'List groups',
    description: 'Groups with id, name, auto-assign mode and member ids. Use an id as group_id.',
    inputSchema: obj({}),
    annotations: READ_ONLY,
    needs: 'read',
    run: async (ctx) => ok({ data: await listGroupsOp(ctx) }),
  },
  {
    name: 'search_contacts',
    title: 'Search contacts',
    description: 'Contacts (requesters) whose name or email contains `q`, newest first.',
    inputSchema: obj({ q: { type: 'string', description: 'Part of a name or email, max 100 characters.' }, page: PAGE, per_page: PER_PAGE }),
    annotations: READ_ONLY,
    needs: 'directory',
    run: async (ctx, a) => ok(await searchContactsOp(ctx, { q: str(a['q']), page: str(a['page']), per_page: str(a['per_page']) })),
  },
  {
    name: 'get_contact',
    title: 'Get contact',
    description: 'One contact with their latest 100 tickets.',
    inputSchema: obj({ id: { type: 'string', description: 'Contact id (see search_contacts).' } }, ['id']),
    annotations: READ_ONLY,
    needs: 'directory',
    run: (ctx, a) => getContactOp(ctx, String(a['id'])),
  },
  {
    name: 'list_articles',
    title: 'List help center articles',
    description: 'Knowledge base articles with their Markdown body and public URL.',
    inputSchema: obj({ published: { type: 'boolean', description: 'Only published (true) or only drafts (false); omit for both.' } }),
    annotations: READ_ONLY,
    needs: 'directory',
    run: async (ctx, a) => ok({ data: await listArticlesOp(ctx, str(a['published'])) }),
  },
  {
    name: 'get_article',
    title: 'Get help center article',
    description: 'One knowledge base article by id or slug.',
    inputSchema: obj({ id: { type: 'string', description: 'Article id or slug.' } }, ['id']),
    annotations: READ_ONLY,
    needs: 'directory',
    run: (ctx, a) => getArticleOp(ctx, String(a['id'])),
  },
  {
    name: 'create_ticket',
    title: 'Create ticket',
    description:
      'Opens a ticket for a requester (created if new); the first message is yours, not the requester\'s. The requester is emailed only when notify_requester is true. Attachments are not supported.',
    inputSchema: obj(
      {
        subject: { type: 'string' },
        body: { type: 'string', description: 'First message, plain text.' },
        requester_email: { type: 'string' },
        requester_name: { type: 'string' },
        priority: { type: 'string', enum: PRIORITIES },
        assignee_id: { type: 'string', description: 'A member id (see list_members).' },
        group_id: { type: 'string', description: 'A group id (see list_groups).' },
        tags: TAGS,
        fields: FIELDS,
        notify_requester: { type: 'boolean', description: 'Send the requester an acknowledgement email (default false).' },
      },
      ['subject', 'body', 'requester_email'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    needs: 'write',
    run: (ctx, a) => {
      const { requester_email, requester_name, ...rest } = a;
      return createTicketOp(ctx, { ...rest, requester: { email: requester_email, name: requester_name } }, { attachments: false, asAgent: true });
    },
  },
  {
    name: 'reply_to_requester',
    title: 'Reply to requester',
    description: 'Adds a public reply from you to the ticket and EMAILS IT TO THE CUSTOMER. Use add_internal_note for anything the customer should not read.',
    inputSchema: obj({ number: NUMBER, body: { type: 'string', description: 'Reply text, plain text.' } }, ['number', 'body']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    needs: 'write',
    // The body is built here, not passed through: the author is always the key owner, never the requester.
    // Like the browser reply, it carries the member's signature and may claim an unassigned ticket.
    run: async (ctx, a) => {
      const number = String(a['number']);
      const before = await ticketByNumber(ctx.ws, number);
      if (!before) return addMessageOp(ctx, number, { body: a['body'], public: true }, { attachments: false, allowRequester: false });
      const me = await ctx.ws.first<{ signature: string | null }>('SELECT signature FROM users WHERE workspace_id = ?1 AND id = ?2', ctx.me);
      // Validate the raw body first, like the browser: empty or oversized bodies go unsigned so they fail with the usual message.
      const raw = typeof a['body'] === 'string' ? a['body'].trim() : '';
      // The signed text is capped at MAX_BODY (addMessage truncates anyway), so a body at the limit is accepted, not rejected.
      const body = !raw || raw.length > MAX_BODY ? raw : withSignature(raw, me?.signature).slice(0, MAX_BODY);
      const r = await addMessageOp(ctx, number, { body, public: true }, { attachments: false, allowRequester: false });
      if ('error' in r || before.assignee_id || !ctx.workspace.assign_on_reply || !ctx.me) return r;
      // Workspace option: whoever answers an unassigned ticket owns it (same as the browser).
      const after = await ticketByNumber(ctx.ws, number);
      if (after) await updateTicket(ctx.deps, ctx.ws, ctx.workspace, after, { assigneeId: ctx.me }, ctx.actor);
      return r;
    },
  },
  {
    name: 'add_internal_note',
    title: 'Add internal note',
    description: 'Adds a private note to the ticket, visible to the team only. Nothing is emailed to the customer.',
    inputSchema: obj({ number: NUMBER, body: { type: 'string', description: 'Note text, plain text.' } }, ['number', 'body']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    needs: 'note',
    run: (ctx, a) => addMessageOp(ctx, String(a['number']), { body: a['body'], public: false }, { attachments: false, allowRequester: false }),
  },
  {
    name: 'update_ticket',
    title: 'Update ticket',
    description:
      'Changes status, priority, assignee, group, tags (replaces the list), subject or custom fields. Only the arguments given change. A new assignee is emailed.',
    inputSchema: obj(
      {
        number: NUMBER,
        status: { type: 'string', enum: STATUSES },
        priority: { type: 'string', enum: PRIORITIES },
        assignee_id: { type: ['string', 'null'], description: 'A member id, `me`, or null to unassign.' },
        group_id: { type: ['string', 'null'], description: 'A group id, or null to clear.' },
        subject: { type: 'string' },
        tags: TAGS,
        fields: FIELDS,
      },
      ['number'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    needs: 'write',
    run: (ctx, a) => {
      const { number, ...changes } = a;
      return updateTicketOp(ctx, String(number), changes);
    },
  },
];

const text = (t: string, isError?: true): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

/** Tools the given permissions allow, in the shape `tools/list` returns. */
export function listTools(perms: Set<McpPerm>): ListedTool[] {
  return TOOLS.filter((t) => perms.has(t.needs)).map(({ needs: _needs, run: _run, ...listed }) => listed);
}

/** True when `name` is a tool at all; the route answers anything else as an unknown tool. */
export function hasTool(name: string): boolean {
  return TOOLS.some((t) => t.name === name);
}

/**
 * Runs a tool. Permissions are checked here, not only in `tools/list`, so a
 * client that calls a tool it was never offered is still refused. Arguments
 * are validated before anything runs, so bad input is a readable tool error.
 */
export async function runTool(caller: McpCaller, deps: Deps, origin: string, name: string, args: unknown): Promise<ToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return text(`Unknown tool: ${name.slice(0, 100)}`, true);
  if (!caller.perms.has(tool.needs)) return text(`This key cannot use ${name}.`, true);
  const invalid = validateArgs(tool.inputSchema, args);
  if (invalid) return text(invalid, true);
  const ctx: OpCtx = { deps, ws: caller.ws, workspace: caller.workspace, actor: caller.actor, me: caller.user.id, origin, role: caller.role };
  const r = await tool.run(ctx, args as Record<string, unknown>);
  if ('error' in r) return text(r.error.message, true);
  return { content: [{ type: 'text', text: JSON.stringify(r.data) }], structuredContent: r.data };
}
