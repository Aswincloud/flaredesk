import type { ContactRow, TicketRow } from './tickets';

export interface MacroRow {
  id: string;
  name: string;
  body: string;
  set_status: string | null;
  is_note: number;
  usage_count: number;
  /** Comma-separated tags added when the macro's message is sent. */
  add_tags?: string | null;
  assign_self?: number;
}

export const MAX_MACRO_BODY = 10_000;
export const DEFAULT_MACRO_BODY = 'Hi {{requester.first_name}},\n\n\n\nBest regards,\n{{agent.first_name}}';

export const PLACEHOLDERS: [string, string][] = [
  ['requester.name', 'Requester full name (or email if unknown)'],
  ['requester.first_name', 'Requester first name, or "there"'],
  ['requester.email', 'Requester email'],
  ['ticket.number', 'Ticket number'],
  ['ticket.subject', 'Ticket subject'],
  ['ticket.status', 'Ticket status'],
  ['agent.name', 'Your name'],
  ['agent.first_name', 'Your first name'],
  ['workspace.name', 'Workspace name'],
];

export interface MacroContext {
  ticket: Pick<TicketRow, 'number' | 'subject' | 'status'>;
  contact: Pick<ContactRow, 'name' | 'email'> | null;
  agent: { name: string };
  workspace: { name: string };
}

const first = (s: string) => s.trim().split(/\s+/)[0] ?? '';

/**
 * Fills `{{placeholders}}` in plain text. Output is still plain text (escaped at
 * render time like every message), so a requester's name can't inject markup.
 * Unknown placeholders are left as-is so typos are visible before sending.
 */
export function renderMacro(body: string, ctx: MacroContext): string {
  const name = ctx.contact?.name?.trim() || ctx.contact?.email || '';
  const values: Record<string, string> = {
    'requester.name': name,
    'requester.first_name': ctx.contact?.name?.trim() ? first(ctx.contact.name) : 'there',
    'requester.email': ctx.contact?.email ?? '',
    'ticket.number': String(ctx.ticket.number),
    'ticket.subject': ctx.ticket.subject,
    'ticket.status': ctx.ticket.status.replace('_', ' '),
    'agent.name': ctx.agent.name,
    'agent.first_name': first(ctx.agent.name),
    'workspace.name': ctx.workspace.name,
  };
  return body.replace(/\{\{\s*([a-z_.]+)\s*\}\}/g, (m, key: string) => (Object.hasOwn(values, key) ? values[key]! : m));
}
