import { auditStmt, SYSTEM, type Actor } from './audit';
import { renderMacro } from './macros';
import type { Deps, Member, WorkspaceRow } from './context';
import type { Scoped } from './db';
import type { GroupRow } from './groups';
import { fieldValues, type FieldRow } from './fields';
import { rateLimit } from './ratelimit';
import {
  addMessage,
  MAX_ACKS_PER_HOUR,
  getContact,
  isPriority,
  isStatus,
  normTags,
  ticketTags,
  updateTicket,
  type TicketChanges,
  type TicketRow,
} from './tickets';

// A deliberately small rules engine. Every condition must match (AND); actions
// run in order and are applied as ONE ticket update with rules disabled, so a
// rule can never trigger itself or another rule (no loops, bounded work).

export type RuleEvent = 'created' | 'updated' | 'breached' | 'idle';

/** Idle rules: hours without activity, 1 hour to 30 days. */
export const MAX_IDLE_HOURS = 720;

export const CONDITION_FIELDS = {
  subject_contains: 'Subject contains',
  body_contains: 'First message contains (created only)',
  requester_domain: 'Requester email domain is',
  channel: 'Channel is',
  priority: 'Priority is',
  status: 'Status is',
  has_tag: 'Has tag',
  group: 'Group is',
  unassigned: 'Is unassigned',
  field: 'Custom field is',
  organization: 'Requester organization is',
} as const;

export const ACTION_TYPES = {
  set_priority: 'Set priority',
  set_status: 'Set status',
  assign: 'Assign to',
  set_group: 'Move to group',
  add_tag: 'Add tag',
  remove_tag: 'Remove tag',
  add_note: 'Add internal note',
  send_reply: 'Reply to requester',
} as const;

export type ConditionField = keyof typeof CONDITION_FIELDS;
export type ActionType = keyof typeof ACTION_TYPES;
export interface Condition {
  field: ConditionField;
  value: string;
}
export interface Action {
  type: ActionType;
  value: string;
}

export interface RuleRow {
  id: string;
  name: string;
  event: RuleEvent;
  idle_hours?: number | null;
  conditions: string;
  actions: string;
  active: number;
  position: number;
  run_count: number;
}

export interface ParsedRule extends Omit<RuleRow, 'conditions' | 'actions'> {
  conditions: Condition[];
  actions: Action[];
}

export const MAX_ROWS = 5;
const CHANNELS = ['email', 'web', 'api', 'chatwoot'];

export function parseRule(r: RuleRow): ParsedRule {
  return { ...r, conditions: JSON.parse(r.conditions) as Condition[], actions: JSON.parse(r.actions) as Action[] };
}

/** Validates raw form rows. Returns cleaned values or an error message. */
export function validateRule(
  input: { name: string; event: string; idleHours?: string; conditions: Condition[]; actions: Action[] },
  ctx: { members: Member[]; groups: GroupRow[]; fields?: FieldRow[]; orgs?: { id: string }[] },
): { name: string; event: RuleEvent; idleHours: number | null; conditions: Condition[]; actions: Action[] } | string {
  const name = input.name.trim();
  if (!name || name.length > 80) return 'Name is required (up to 80 characters).';
  if (input.event !== 'created' && input.event !== 'updated' && input.event !== 'breached' && input.event !== 'idle') return 'Choose when the rule runs.';
  let idleHours: number | null = null;
  if (input.event === 'idle') {
    const h = (input.idleHours ?? '').trim();
    idleHours = /^\d{1,4}$/.test(h) ? Number(h) : NaN;
    if (!(idleHours >= 1 && idleHours <= MAX_IDLE_HOURS)) return `Give the number of quiet hours (1 to ${MAX_IDLE_HOURS}).`;
  }
  const conditions: Condition[] = [];
  for (const c of input.conditions.slice(0, MAX_ROWS)) {
    if (!c.field) continue;
    if (!Object.hasOwn(CONDITION_FIELDS, c.field)) return 'Unknown condition.';
    const v = c.value.trim();
    if (c.field === 'unassigned') {
      conditions.push({ field: c.field, value: '' });
      continue;
    }
    if (!v || v.length > 200) return `Give "${CONDITION_FIELDS[c.field]}" a value (up to 200 characters).`;
    if (c.field === 'priority' && !isPriority(v)) return 'Unknown priority in conditions.';
    if (c.field === 'status' && !isStatus(v)) return 'Unknown status in conditions.';
    if (c.field === 'channel' && !CHANNELS.includes(v)) return 'Unknown channel in conditions.';
    if (c.field === 'group' && !ctx.groups.some((g) => g.id === v)) return 'Unknown group in conditions.';
    if (c.field === 'organization' && !(ctx.orgs ?? []).some((o) => o.id === v)) return 'Unknown organization in conditions.';
    if (c.field === 'body_contains' && input.event !== 'created') return 'The first-message condition only works for "created" rules.';
    if (c.field === 'field') {
      const i = v.indexOf(':');
      const f = (ctx.fields ?? []).find((x) => x.id === v.slice(0, i));
      if (i <= 0 || !f || !v.slice(i + 1)) return 'Unknown custom field in conditions.';
    }
    conditions.push({ field: c.field, value: c.field === 'has_tag' ? (normTags(v)[0] ?? '') : c.field === 'requester_domain' ? v.toLowerCase().replace(/^@/, '') : v });
  }
  const actions: Action[] = [];
  for (const a of input.actions.slice(0, MAX_ROWS)) {
    if (!a.type) continue;
    if (!Object.hasOwn(ACTION_TYPES, a.type)) return 'Unknown action.';
    const v = a.value.trim();
    if (a.type === 'set_priority' && !isPriority(v)) return 'Choose a priority for "Set priority".';
    if (a.type === 'set_status' && !isStatus(v)) return 'Choose a status for "Set status".';
    if (a.type === 'assign' && !ctx.members.some((m) => m.id === v)) return 'Choose an agent for "Assign to".';
    if (a.type === 'set_group' && !ctx.groups.some((g) => g.id === v)) return 'Choose a group for "Move to group".';
    if (a.type === 'add_tag' && !normTags(v).length) return 'Give "Add tag" a tag.';
    if (a.type === 'remove_tag' && !normTags(v).length) return 'Give "Remove tag" a tag.';
    if (a.type === 'add_note' && (!v || v.length > 2000)) return 'Give "Add internal note" a text (up to 2000 characters).';
    if (a.type === 'send_reply' && (!v || v.length > 2000)) return 'Give "Reply to requester" a text (up to 2000 characters).';
    actions.push({ type: a.type, value: a.type === 'add_tag' || a.type === 'remove_tag' ? normTags(v)[0]! : v });
  }
  if (!actions.length) return 'Add at least one action.';
  // Update rules fire when a ticket starts matching, so they need something to start matching.
  if (input.event === 'updated' && !conditions.length) return 'Rules that run on update need at least one condition.';
  return { name, event: input.event, idleHours, conditions, actions };
}

export interface MatchContext {
  ticket: TicketRow;
  tags: string[];
  requesterEmail: string | null;
  requesterOrg?: string | null;
  firstMessage: string | null;
  /** Custom field values by field id. */
  fields?: Record<string, string>;
}

export function matches(conditions: Condition[], m: MatchContext): boolean {
  const lc = (s: string | null | undefined) => (s ?? '').toLowerCase();
  return conditions.every((c) => {
    switch (c.field) {
      case 'subject_contains':
        return lc(m.ticket.subject).includes(lc(c.value));
      case 'body_contains':
        return lc(m.firstMessage).includes(lc(c.value));
      case 'requester_domain':
        return lc(m.requesterEmail).endsWith('@' + lc(c.value));
      case 'channel':
        return m.ticket.channel === c.value;
      case 'priority':
        return m.ticket.priority === c.value;
      case 'status':
        return m.ticket.status === c.value;
      case 'has_tag':
        return m.tags.includes(c.value);
      case 'group':
        return m.ticket.group_id === c.value;
      case 'unassigned':
        return !m.ticket.assignee_id;
      case 'organization':
        return !!m.requesterOrg && m.requesterOrg === c.value;
      case 'field': {
        // value is "<field id>:<expected value>"
        const i = c.value.indexOf(':');
        const id = c.value.slice(0, i);
        return i > 0 && lc(m.fields?.[id]) === lc(c.value.slice(i + 1));
      }
      default:
        return false;
    }
  });
}

/**
 * Runs the workspace's active rules for an event. Matching rules' changes are
 * merged (later rules win per field) and applied in one update.
 *
 * Update rules are edge-triggered: they fire only when the ticket did NOT
 * match before this update and does now. Otherwise "priority is urgent ->
 * assign to X" would undo every manual reassignment of an urgent ticket and
 * note-adding rules would repeat on every edit.
 */
export async function runRules(
  deps: Deps,
  ws: Scoped,
  w: WorkspaceRow,
  ticket: TicketRow,
  event: RuleEvent,
  firstMessage: string | null = null,
  prev?: { ticket: TicketRow; tags?: string[]; fields?: Record<string, string> },
  /** `automated`: the ticket came from an auto-reply, bounce or list mail; never answer those. */
  opts: { automated?: boolean } = {},
): Promise<TicketRow> {
  const rows = await ws.all<RuleRow>(
    'SELECT id, name, event, idle_hours, conditions, actions, active, position, run_count FROM rules WHERE workspace_id = ?1 AND event = ?2 AND active = 1 ORDER BY position, created_at LIMIT 50',
    event,
  );
  if (!rows.length) return ticket;
  const [tags, contact, fields] = await Promise.all([ticketTags(ws, ticket.id), getContact(ws, ticket.contact_id), fieldValues(ws, ticket.id)]);
  const ctx: MatchContext = { ticket, tags, requesterEmail: contact?.email ?? null, requesterOrg: contact?.organization_id ?? null, firstMessage, fields };
  const before: MatchContext | null = event === 'updated' && prev ? { ...ctx, ticket: prev.ticket, tags: prev.tags ?? tags, fields: prev.fields ?? fields } : null;
  const fired: ParsedRule[] = [];
  for (const raw of rows) {
    let rule: ParsedRule;
    try {
      rule = parseRule(raw);
    } catch {
      continue;
    }
    if (!matches(rule.conditions, ctx)) continue;
    if (event === 'updated' && (!rule.conditions.length || (before && matches(rule.conditions, before)))) continue;
    fired.push(rule);
  }
  return applyRules(deps, ws, w, ticket, fired, tags, opts);
}

/** Applies fired rules' actions as one merged update (later rules win per field) plus their notes. */
async function applyRules(deps: Deps, ws: Scoped, w: WorkspaceRow, ticket: TicketRow, fired: ParsedRule[], tags: string[], opts: { automated?: boolean } = {}): Promise<TicketRow> {
  if (!fired.length) return ticket;
  const changes: TicketChanges = {};
  const addTags = new Set<string>();
  const removeTags = new Set<string>();
  const notes: string[] = [];
  let reply: string | null = null;
  for (const rule of fired) {
    for (const a of rule.actions) {
      if (a.type === 'set_priority' && isPriority(a.value)) changes.priority = a.value;
      else if (a.type === 'set_status' && isStatus(a.value)) changes.status = a.value;
      else if (a.type === 'assign') changes.assigneeId = a.value;
      else if (a.type === 'set_group') changes.groupId = a.value;
      else if (a.type === 'add_tag') {
        addTags.add(a.value);
        removeTags.delete(a.value);
      } else if (a.type === 'remove_tag') {
        removeTags.add(a.value);
        addTags.delete(a.value);
      }
      else if (a.type === 'add_note') notes.push(a.value);
      // One customer email per run at most: later rules win, like other fields.
      else if (a.type === 'send_reply') reply = a.value;
    }
  }
  // Rules are validated when saved, but agents and groups can disappear later.
  // Drop just those actions instead of losing every other rule's changes.
  if (changes.assigneeId || changes.groupId) {
    const [member, group] = await Promise.all([
      changes.assigneeId ? ws.first("SELECT user_id FROM memberships WHERE workspace_id = ?1 AND user_id = ?2 AND role != 'collaborator'", changes.assigneeId) : Promise.resolve({}),
      changes.groupId ? ws.first('SELECT id FROM groups WHERE workspace_id = ?1 AND id = ?2', changes.groupId) : Promise.resolve({}),
    ]);
    if (!member) delete changes.assigneeId;
    if (!group) delete changes.groupId;
  }
  if (addTags.size || removeTags.size) {
    // Later rules win: an add after a remove of the same tag keeps it, and vice versa.
    const merged = [...new Set([...tags, ...addTags])].filter((t) => !removeTags.has(t));
    if (merged.length !== tags.length || merged.some((t) => !tags.includes(t))) changes.tags = merged;
  }
  const actor: Actor = { ...SYSTEM, name: `Rule: ${fired.map((r) => r.name).join(', ')}`.slice(0, 200) };
  await ws.batch(fired.map((r) => ws.prepare('UPDATE rules SET run_count = run_count + 1 WHERE workspace_id = ?1 AND id = ?2', r.id)));
  let next = ticket;
  try {
    if (Object.keys(changes).length) next = await updateTicket(deps, ws, w, ticket, changes, actor, { noRules: true });
  } catch (e) {
    // e.g. an assignee who has since left; the rest of the ticket flow must go on.
    console.warn('rule actions failed', e);
  }
  for (const note of notes) {
    next = (await addMessage(deps, ws, w, next, { body: note, public: false, authorType: 'system', actor })).ticket;
  }
  if (reply) {
    const contact = await getContact(ws, next.contact_id);
    if (contact?.email) {
      // A rule reply is an automatic mail to an address nobody has verified
      // (From: on inbound mail is forgeable), exactly like the
      // acknowledgement, so it gets the same two guards: a new ticket from
      // automated mail (auto-replies, bounces, lists: that is how mail loops
      // start) is not answered, and a cap per address keeps the desk from
      // being used to flood a third party (it also bounds later idle/update
      // replies on such tickets, which don't know how the ticket arrived). The rule's other actions still apply; the skip is logged.
      const skipped = opts.automated
        ? 'automated sender'
        : (await rateLimit(deps.env.DB, w.id, `rule-reply-to:${contact.email}`, MAX_ACKS_PER_HOUR, 3600_000))
          ? null
          : 'too many automatic replies to this address in the last hour';
      if (skipped) {
        await auditStmt(ws, next.id, actor, 'rule.reply_skipped', skipped).run();
      } else {
        // The customer sees the workspace as the author, never the internal rule name.
        const body = renderMacro(reply, { ticket: next, contact, agent: { name: w.name }, workspace: w });
        next = (await addMessage(deps, ws, w, next, { body, public: true, authorType: 'system', actor: { ...SYSTEM, name: w.name } })).ticket;
        // The message itself is authored as the workspace, so record which rule sent it.
        await auditStmt(ws, next.id, actor, 'rule.reply').run();
      }
    }
  }
  return next;
}

/** Most tickets one cron run looks at per workspace, to stay inside D1's per-invocation query budget. */
const IDLE_CHECKS_PER_RUN = 40;

/**
 * Time-based rules ("pending with no activity for 72 hours → add a reminder
 * note"). A ticket is (re)considered only once it has been quiet for the
 * rule's hours AND has changed since the rule last looked at it, so a quiet
 * spell fires each rule at most once and non-matching tickets are not
 * rescanned every five minutes. A requester-organization change that does not
 * touch the ticket is therefore seen only after the ticket's next activity.
 */
export async function runIdleRules(deps: Deps, ws: Scoped, w: WorkspaceRow, t: number): Promise<number> {
  const rows = await ws.all<RuleRow>(
    "SELECT id, name, event, idle_hours, conditions, actions, active, position, run_count FROM rules WHERE workspace_id = ?1 AND event = 'idle' AND active = 1 ORDER BY position, created_at LIMIT 50",
  );
  let budget = IDLE_CHECKS_PER_RUN;
  let fired = 0;
  for (const raw of rows) {
    if (budget <= 0) break;
    let rule: ParsedRule;
    try {
      rule = parseRule(raw);
    } catch {
      continue;
    }
    if (!rule.idle_hours) continue;
    const tickets = await ws.all<TicketRow>(
      `SELECT t.* FROM tickets t WHERE t.workspace_id = ?1 AND t.status != 'closed' AND t.updated_at <= ?2
         AND NOT EXISTS (SELECT 1 FROM rule_checks k WHERE k.workspace_id = t.workspace_id AND k.rule_id = ?3 AND k.ticket_id = t.id AND k.checked_at >= t.updated_at)
       ORDER BY t.updated_at LIMIT ?4`,
      t - rule.idle_hours * 3_600_000,
      rule.id,
      budget,
    );
    for (const ticket of tickets) {
      budget--;
      let checkedAt = t;
      try {
        const [tags, contact, fields] = await Promise.all([ticketTags(ws, ticket.id), getContact(ws, ticket.contact_id), fieldValues(ws, ticket.id)]);
        const ctx: MatchContext = { ticket, tags, requesterEmail: contact?.email ?? null, requesterOrg: contact?.organization_id ?? null, firstMessage: null, fields };
        if (matches(rule.conditions, ctx)) {
          const next = await applyRules(deps, ws, w, ticket, [rule], tags);
          // The rule's own changes bump updated_at; they must not count as new activity.
          checkedAt = Math.max(t, next.updated_at, Date.now());
          fired++;
          // Nor for the other idle rules that had already seen this quiet
          // spell: otherwise two rules keep re-arming each other forever
          // (e.g. "remind after 48h" and "tag after 96h" emailing the
          // customer every few days). Rules that haven't fired yet keep
          // counting from this change, so escalation chains still work.
          await ws.run(
            'UPDATE rule_checks SET checked_at = ?4 WHERE workspace_id = ?1 AND ticket_id = ?2 AND rule_id != ?3 AND checked_at >= ?5',
            ticket.id,
            rule.id,
            checkedAt,
            ticket.updated_at,
          );
        }
      } catch (e) {
        console.error('idle rule failed', rule.id, ticket.id, e);
      }
      await ws.run(
        'INSERT INTO rule_checks (workspace_id, rule_id, ticket_id, checked_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (workspace_id, rule_id, ticket_id) DO UPDATE SET checked_at = excluded.checked_at',
        rule.id,
        ticket.id,
        checkedAt,
      );
    }
  }
  return fired;
}
