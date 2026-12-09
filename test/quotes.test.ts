import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { splitQuoted } from '../src/lib/quotes';
import { makeWorkspace } from './helpers';

describe('quoted email history', () => {
  it('splits at attributions, Outlook headers and trailing > blocks', () => {
    expect(splitQuoted('Thanks, that worked!\n\nOn Tue, 8 Dec 2026 at 10:00, Support <s@x.test> wrote:\n> Try again\n> please')).toEqual({
      main: 'Thanks, that worked!',
      quoted: 'On Tue, 8 Dec 2026 at 10:00, Support <s@x.test> wrote:\n> Try again\n> please',
    });
    expect(splitQuoted('Danke!\n\nAm 08.12.2026 um 10:00 schrieb Support <s@x.test>:\n> Hallo').main).toBe('Danke!');
    expect(splitQuoted('Still broken.\n\nFrom: Support <s@x.test>\nSent: Tuesday\nTo: me\nSubject: Re: Help\n\nOld text').quoted).toMatch(/^From: Support/);
    expect(splitQuoted('See below\n\n> old line\n>\n> older').quoted).toBe('> old line\n>\n> older');
    // Inline quoting with answers in between is not folded.
    expect(splitQuoted('> question one\nanswer one\n> question two\nanswer two').quoted).toBe('');
    // Only a quote: keep everything visible.
    expect(splitQuoted('On Mon, X wrote:\n> hi').quoted).toBe('');
    expect(splitQuoted('Plain message').quoted).toBe('');
  });

  it('folds the history in requester messages on the ticket page', async () => {
    const w = await makeWorkspace();
    await w.browser.post('/tickets/new', { email: 'q@example.com', subject: 'Quoted', body: 'first', priority: 'normal' });
    await env.DB.prepare("UPDATE messages SET author_type = 'contact', body_text = ?2 WHERE workspace_id = ?1")
      .bind(w.workspaceId, 'New answer <b>here</b>\n\nOn Mon, Agent wrote:\n> old stuff')
      .run();
    const page = await (await w.browser.get('/tickets/1')).text();
    expect(page).toContain('New answer &lt;b&gt;here&lt;/b&gt;');
    expect(page).toContain('<summary class="small muted">Show quoted text</summary>');
    expect(page).toContain('&gt; old stuff');
  });
});
