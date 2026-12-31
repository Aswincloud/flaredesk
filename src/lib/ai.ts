import { auditStmt } from './audit';
import type { Deps } from './context';
import { newId, now, type Scoped } from './db';
import { escapeHtml, truncate } from './text';
import { isPriority, normTags, type TicketRow } from './tickets';

export const TRIAGE_MODEL = '@cf/meta/llama-3.1-8b-instruct';

export interface Triage {
  priority: string | null;
  tags: string[];
  summary: string;
}

/** Pulls the first JSON object out of a model reply and validates it. */
export function parseTriage(raw: string): Triage | null {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]) as Record<string, unknown>;
    const summary = typeof o['summary'] === 'string' ? o['summary'].trim() : '';
    if (!summary) return null;
    return {
      priority: isPriority(o['priority']) ? o['priority'] : null,
      tags: Array.isArray(o['tags']) ? normTags(o['tags'].filter((x): x is string => typeof x === 'string')).slice(0, 5) : [],
      summary: truncate(summary.replace(/\s+/g, ' '), 200),
    };
  } catch {
    return null;
  }
}

/**
 * Suggests priority, tags and a summary as an internal note. It only suggests:
 * the model's output never changes the ticket by itself, so a bad answer costs
 * nothing but a note.
 */
export async function triage(deps: Deps, ws: Scoped, ticket: TicketRow, body: string): Promise<Triage | null> {
  const ai = deps.env.AI;
  if (!ai) return null;
  const prompt =
    'You triage customer support tickets. Reply with JSON only: ' +
    '{"priority":"low|normal|high|urgent","tags":["up to 3 short lowercase tags"],"summary":"one sentence"}.\n\n' +
    `Subject: ${ticket.subject}\n\n${truncate(body, 4000)}`;
  const out = (await ai.run(TRIAGE_MODEL as Parameters<Ai['run']>[0], { prompt, max_tokens: 200 } as never)) as { response?: string } | string;
  const text = typeof out === 'string' ? out : (out?.response ?? '');
  const t = parseTriage(text);
  if (!t) return null;
  const note = `AI triage suggestion\nPriority: ${t.priority ?? '—'}\nTags: ${t.tags.join(', ') || '—'}\nSummary: ${t.summary}`;
  await ws.batch([
    ws.prepare(
      `INSERT INTO messages (workspace_id, id, ticket_id, author_type, author_name, public, body_text, body_html, created_at)
       VALUES (?1, ?2, ?3, 'system', 'AI triage', 0, ?4, ?5, ?6)`,
      newId(),
      ticket.id,
      note,
      escapeHtml(note).replace(/\n/g, '<br>'),
      now(),
    ),
    auditStmt(ws, ticket.id, { type: 'system', name: 'AI triage' }, 'ai.triage'),
  ]);
  return t;
}

const LANG: Record<string, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian' };

/**
 * Drafts a reply for the agent from the public thread and up to three
 * matching help-center articles. The draft goes into the composer for the
 * agent to edit; nothing is sent or stored. Returns null without the binding
 * or when the model gives nothing usable.
 */
export async function suggestReply(
  ai: Ai | undefined,
  ctx: { subject: string; thread: { from: string; text: string }[]; articles: { title: string; body: string }[]; workspace: string; locale: string; agent: string },
): Promise<string | null> {
  if (!ai) return null;
  const thread = ctx.thread
    .slice(-8)
    .map((m) => `${m.from}: ${truncate(m.text, 1500)}`)
    .join('\n\n');
  const kb = ctx.articles.length
    ? 'Help-center articles you may use (do not invent anything beyond them and the thread):\n' +
      ctx.articles.map((a) => `# ${a.title}\n${truncate(a.body, 1200)}`).join('\n\n')
    : 'No help-center articles matched; do not invent product facts or policies.';
  const prompt =
    `You are a helpful, concise customer support agent named ${ctx.agent} at ${ctx.workspace}. ` +
    `Write the next reply to the customer in ${LANG[ctx.locale] ?? 'English'}. Be friendly and specific, keep it under 150 words, ` +
    'ask for missing details if needed, and do not add a signature or placeholders.\n\n' +
    `${kb}\n\nTicket subject: ${ctx.subject}\n\nConversation so far:\n${thread}\n\nReply:`;
  const out = (await ai.run(TRIAGE_MODEL as Parameters<Ai['run']>[0], { prompt, max_tokens: 400 } as never)) as { response?: string } | string;
  const text = (typeof out === 'string' ? out : (out?.response ?? '')).trim();
  return text ? truncate(text.replace(/^reply:\s*/i, ''), 4000) : null;
}
