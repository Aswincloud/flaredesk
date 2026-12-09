import type { Deps, WorkspaceRow } from './context';
import { validWebhookUrl } from './webhooks';

// Chat notifications: a Slack-compatible incoming webhook ({"text": ...}),
// which Slack, Mattermost and Rocket.Chat all accept. Best effort and
// asynchronous: a slow or broken chat never delays or fails ticket work.

export type ChatEvent = 'created' | 'sla' | 'csat';
export const CHAT_EVENTS: [ChatEvent, string][] = [
  ['created', 'New tickets'],
  ['sla', 'SLA breaches'],
  ['csat', 'Bad satisfaction ratings'],
];

export function wantsChat(w: Pick<WorkspaceRow, 'chat_webhook_url' | 'chat_events'>, event: ChatEvent): boolean {
  return !!w.chat_webhook_url && (w.chat_events ?? '').split(',').includes(event);
}

/**
 * Makes customer text inert in chat: Slack's mrkdwn treats <, > and &
 * specially, and Mattermost/Rocket.Chat also act on @channel/@all mentions
 * and Markdown links, so a zero-width space breaks those up.
 */
export function chatEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '@\u200b')
    .replace(/\]\(/g, ']\u200b(');
}

export async function postChat(url: string, text: string): Promise<boolean> {
  // Same egress rules as webhooks, and no redirects: a 30x must not bounce us
  // to an internal address after the URL check.
  if (!validWebhookUrl(url)) return false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'flaredesk-chat/1' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function notifyChat(deps: Deps, w: WorkspaceRow, event: ChatEvent, text: string): void {
  if (!wantsChat(w, event)) return;
  deps.waitUntil(postChat(w.chat_webhook_url!, text));
}

export function ticketLink(deps: Deps, number: number, subject: string): string {
  return `<${deps.origin}/tickets/${number}|#${number} ${chatEscape(subject.slice(0, 120))}>`;
}
