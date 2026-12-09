import type { Deps, WorkspaceRow } from './context';
import type { Scoped } from './db';
import { SYSTEM } from './audit';
import { addMessage, createTicket, deleteTickets, updateTicket, type Priority } from './tickets';

// Sample tickets let a new workspace see a realistic inbox before wiring up
// email. They all carry the `sample` tag so they can be removed in one click
// without touching real tickets.
export const SAMPLE_TAG = 'sample';

interface Sample {
  subject: string;
  body: string;
  name: string;
  email: string;
  priority: Priority;
  tags: string[];
  reply?: string;
  note?: string;
  status?: 'open' | 'pending' | 'solved';
}

const SAMPLES: Sample[] = [
  {
    subject: 'Cannot log in after password reset',
    body: 'Hi, I reset my password this morning but the login page keeps saying "invalid credentials". Can you help?',
    name: 'Riley Example',
    email: 'riley@example.com',
    priority: 'high',
    tags: ['login'],
    reply: 'Sorry about that, Riley! I have cleared the lock on your account. Could you try again and let me know?',
    status: 'pending',
  },
  {
    subject: 'Invoice shows the wrong company name',
    body: 'Our invoice for last month lists "Example Ltd" but we renamed to "Example Group". Could you reissue it?',
    name: 'Sam Sample',
    email: 'sam@example.com',
    priority: 'normal',
    tags: ['billing'],
    note: 'Billing can reissue from the admin panel; we need the new VAT number first.',
    status: 'open',
  },
  {
    subject: 'Feature request: export to CSV',
    body: 'It would be great to export our order history as CSV for our accountant.',
    name: 'Jordan Demo',
    email: 'jordan@example.com',
    priority: 'low',
    tags: ['feature-request'],
  },
  {
    subject: 'Dashboard is down for our team',
    body: 'Since 9:00 nobody on our team can reach the dashboard. This is blocking all of us!',
    name: 'Alex Placeholder',
    email: 'alex@example.com',
    priority: 'urgent',
    tags: ['outage'],
  },
  {
    subject: 'Thanks for the quick fix',
    body: 'Just wanted to say the sync issue is gone. Great work!',
    name: 'Casey Test',
    email: 'casey@example.com',
    priority: 'normal',
    tags: ['feedback'],
    reply: 'Glad to hear it, Casey. Closing this one; reply any time if it comes back.',
    status: 'solved',
  },
];

export async function sampleCount(ws: Scoped): Promise<number> {
  const r = await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1 AND is_sample = 1');
  return r?.n ?? 0;
}

/** Creates the sample tickets. Replies are `silent` so nothing is ever emailed to the fake requesters. */
export async function addSampleData(deps: Deps, ws: Scoped, w: WorkspaceRow, agent: { id: string; name: string }): Promise<number> {
  if ((await sampleCount(ws)) > 0) return 0;
  const actor = { type: 'agent' as const, id: agent.id, name: agent.name };
  for (const s of SAMPLES) {
    let { ticket } = await createTicket(deps, ws, w, {
      subject: s.subject,
      body: s.body,
      channel: 'web',
      contact: { email: s.email, name: s.name },
      priority: s.priority,
      tags: [...s.tags, SAMPLE_TAG],
      actor: SYSTEM,
      acknowledge: false,
    });
    await ws.run('UPDATE tickets SET is_sample = 1 WHERE workspace_id = ?1 AND id = ?2', ticket.id);
    if (s.reply) ticket = (await addMessage(deps, ws, w, ticket, { body: s.reply, public: true, authorType: 'agent', actor, silent: true })).ticket;
    if (s.note) ticket = (await addMessage(deps, ws, w, ticket, { body: s.note, public: false, authorType: 'agent', actor })).ticket;
    if (s.status) await updateTicket(deps, ws, w, ticket, { status: s.status }, actor, { silent: true });
  }
  return SAMPLES.length;
}

export async function removeSampleData(deps: Deps, ws: Scoped): Promise<number> {
  // By flag, never by tag: the tag may have spread to real tickets (merge, rules).
  const rows = await ws.all<{ id: string }>('SELECT id FROM tickets WHERE workspace_id = ?1 AND is_sample = 1');
  const n = await deleteTickets(
    deps.env,
    ws,
    rows.map((r) => r.id),
  );
  // Only the sample requesters, and only if nothing else references them.
  const emails = SAMPLES.map((s) => s.email);
  for (const email of emails) {
    await ws.run(
      `DELETE FROM contacts WHERE workspace_id = ?1 AND email = ?2
       AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.workspace_id = ?1 AND t.contact_id = contacts.id)`,
      email,
    );
  }
  await ws.run('DELETE FROM tags WHERE workspace_id = ?1 AND name = ?2 AND NOT EXISTS (SELECT 1 FROM ticket_tags tt WHERE tt.workspace_id = ?1 AND tt.tag = ?2)', SAMPLE_TAG);
  return n;
}
