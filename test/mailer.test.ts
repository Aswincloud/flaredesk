import { describe, expect, it } from 'vitest';
import { buildMime, emailHtml, encodeAddress } from '../src/lib/mailer';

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

  // Headers end at the first blank line; folded lines are unfolded.
  const headerOf = (raw: string, name: string) => {
    const head = raw.slice(0, raw.indexOf('\r\n\r\n')).replace(/\r\n[ \t]+/g, ' ');
    return new RegExp(`^${name}: (.*)$`, 'm').exec(head)![1]!;
  };
  const decodeWords = (v: string) =>
    v
      // Whitespace between two encoded-words is not part of the text (RFC 2047 6.2).
      .replace(/\?=\s+=\?/g, '?==?')
      .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b: string) => new TextDecoder().decode(Uint8Array.from(atob(b), (ch) => ch.charCodeAt(0))));

  it('encodes a non-ASCII sender name instead of sending raw 8-bit header bytes', () => {
    const raw = buildMime({ to: 'a@example.com', from: '"Müller & Söhne Kundendienst" <support@example.com>', subject: 'Hi', text: 'x' }, {});
    const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
    expect(head).toMatch(/^[\x00-\x7f]*$/);
    const from = headerOf(raw, 'From');
    expect(from).toMatch(/ <support@example\.com>$/);
    expect(decodeWords(from)).toBe('Müller & Söhne Kundendienst <support@example.com>');
    // An ASCII name keeps its quotes even when the address itself is not ASCII.
    expect(headerOf(buildMime({ to: 'a@example.com', from: '"Acme, Inc." <support@bücher.example>', subject: 'Hi', text: 'x' }, {}), 'From')).toMatch(/^"Acme, Inc\." </);
    // ASCII names are left exactly as they were.
    expect(headerOf(buildMime({ to: 'a@example.com', from: '"Acme" <support@example.com>', subject: 'Hi', text: 'x' }, {}), 'From')).toBe('"Acme" <support@example.com>');
  });

  it('splits a long non-ASCII subject into short encoded-words on character boundaries', () => {
    const subject = '[#12] ' + 'Größenänderung für Bestellung 😀 – Rückfrage zur Lieferung nach Österreich. '.repeat(3).trim();
    const raw = buildMime({ to: 'a@example.com', from: 'Acme <support@example.com>', subject, text: 'x' }, {});
    const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
    expect(head).toMatch(/^[\x00-\x7f]*$/);
    // RFC 2047: a line that carries an encoded-word is at most 76 characters.
    for (const line of head.split('\r\n').filter((l) => l.includes('=?UTF-8?'))) expect(line.length).toBeLessThanOrEqual(76);
    const words = head.match(/=\?UTF-8\?B\?[^?]*\?=/g)!;
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) expect(w.length).toBeLessThanOrEqual(75);
    // Each word decodes on its own (no character cut in half), and together they are the subject.
    expect(decodeWords(headerOf(raw, 'Subject'))).toBe(subject);
  });

  it('renders the footer separately', () => {
    const html = emailHtml('Body\n--\nFooter');
    expect(html.indexOf('Body')).toBeLessThan(html.indexOf('border-top'));
    expect(html).toContain('Footer');
  });
});

describe('encodeAddress', () => {
  it('passes ASCII through unchanged', () => {
    expect(encodeAddress('Support <help@example.com>')).toBe('Support <help@example.com>');
    expect(encodeAddress('help@example.com')).toBe('help@example.com');
  });

  it('encodes a non-ASCII display name, quoted or not', () => {
    for (const v of ['Müller Support <help@example.com>', '"Müller Support" <help@example.com>', '  "Müller Support"   <help@example.com>  ']) {
      const out = encodeAddress(v);
      expect(out).toMatch(/^=\?UTF-8\?B\?[^?]+\?= <help@example\.com>$/);
      expect(out).not.toMatch(/[^\x20-\x7e\r\n]/);
    }
  });

  it('keeps quotes on an ASCII name when the input had non-ASCII elsewhere', () => {
    expect(encodeAddress('"Acme, Inc" <hé@example.com>')).toBe('"Acme, Inc" <hé@example.com>');
  });

  it('returns a bare address when the name is empty', () => {
    expect(encodeAddress('"" <hé@example.com>')).toBe('<hé@example.com>');
    expect(encodeAddress(' <hé@example.com> ')).toBe('<hé@example.com>');
  });

  it('leaves malformed input alone', () => {
    for (const v of ['Müller', 'Müller <a@b', 'Mü"ller <a@b.c>', 'Müller <a<b@c.d>', 'Mü<ller <a@b.c>', 'Müller <>']) {
      expect(encodeAddress(v)).toBe(v);
    }
  });

  it('stays linear on long runs of spaces (no ReDoS)', () => {
    const evil = 'é' + ' '.repeat(50_000) + '"';
    const t0 = performance.now();
    expect(encodeAddress(evil)).toBe(evil);
    expect(encodeAddress('é' + ' '.repeat(50_000) + '<a@b.c')).toBe('é' + ' '.repeat(50_000) + '<a@b.c');
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
