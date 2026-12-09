import { describe, expect, it } from 'vitest';
import { buildMime, emailHtml } from '../src/lib/mailer';

function decodeParts(raw: string): Record<string, string> {
  const boundary = /boundary="([^"]+)"/.exec(raw)![1]!;
  const out: Record<string, string> = {};
  for (const chunk of raw.split(`--${boundary}`).slice(1, -1)) {
    const [head, body] = chunk.split('\r\n\r\n');
    const type = /Content-Type: ([^;]+)/.exec(head!)![1]!;
    out[type] = new TextDecoder().decode(Uint8Array.from(atob(body!.replace(/\r\n/g, '')), (ch) => ch.charCodeAt(0)));
  }
  return out;
}

describe('outbound mail', () => {
  it('builds multipart/alternative with an escaped HTML part', () => {
    const raw = buildMime(
      { to: 'a@example.com', from: 'Acme <support@example.com>', subject: 'Héllo [#1]\r\nBcc: evil@example.com', text: 'Hi <b>there</b>\nSee https://example.com/x\n\n--\nReply above this line' },
      { 'Message-ID': '<m1@example.com>' },
    );
    expect(raw).toContain('Content-Type: multipart/alternative; boundary="fd-');
    expect(raw).not.toMatch(/^Bcc:/m);
    expect(raw).toContain('Subject: =?UTF-8?B?');
    const parts = decodeParts(raw);
    expect(parts['text/plain']).toContain('Hi <b>there</b>');
    const html = parts['text/html']!;
    expect(html).toContain('Hi &lt;b&gt;there&lt;/b&gt;');
    expect(html).toContain('<a href="https://example.com/x"');
    expect(html).toContain('Reply above this line');
    expect(html).not.toContain('<b>there');
  });

  it('renders the footer separately', () => {
    const html = emailHtml('Body\n--\nFooter');
    expect(html.indexOf('Body')).toBeLessThan(html.indexOf('border-top'));
    expect(html).toContain('Footer');
  });
});
