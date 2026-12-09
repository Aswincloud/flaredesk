// Message bodies are stored as plain text plus a "sanitised html" rendering
// that we generate ourselves from the text. We never store or render HTML that
// came from outside: inbound HTML-only mail is flattened to text first. That
// makes sanitisation a matter of escaping, which is hard to get wrong.

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ESC[ch]!);
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;

/** Escapes text, turns http(s) URLs into links and newlines into <br>. */
export function textToHtml(text: string): string {
  const parts: string[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const idx = m.index ?? 0;
    parts.push(escapeHtml(text.slice(last, idx)));
    const url = escapeHtml(m[0]);
    parts.push(`<a href="${url}" rel="noopener noreferrer nofollow" target="_blank">${url}</a>`);
    last = idx + m[0].length;
  }
  parts.push(escapeHtml(text.slice(last)));
  return parts
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '<br>');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** Very small HTML → text flattener for inbound mail that has no text part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (all, e: string) => {
      if (e[0] === '#') {
        const code = e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
      }
      return ENTITIES[e.toLowerCase()] ?? all;
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Drops quoted history from an email reply so threads stay readable. */
export function stripQuotedReply(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^On .{4,200} wrote:\s*$/.test(line) || /^-{2,}\s*Original Message\s*-{2,}/i.test(line)) break;
    // "On ... \n wrote:" split over two lines by some clients.
    if (/^On .{4,200}$/.test(line) && /^.{0,80}wrote:\s*$/.test(lines[i + 1] ?? '')) break;
    if (/^>/.test(line)) continue;
    out.push(line);
  }
  const s = out.join('\n').trim();
  return s || text.trim();
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

export const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

export function normEmail(s: string | null | undefined): string {
  return (s ?? '').trim().toLowerCase();
}
