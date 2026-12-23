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

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
  // What mail clients commonly emit for typography and Western European text.
  rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  bull: '\u2022', middot: '\u00b7', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', euro: '\u20ac', pound: '\u00a3', deg: '\u00b0',
  laquo: '\u00ab', raquo: '\u00bb', szlig: '\u00df',
  auml: '\u00e4', ouml: '\u00f6', uuml: '\u00fc', Auml: '\u00c4', Ouml: '\u00d6', Uuml: '\u00dc',
  eacute: '\u00e9', egrave: '\u00e8', ecirc: '\u00ea', agrave: '\u00e0', acirc: '\u00e2', ccedil: '\u00e7', ocirc: '\u00f4', ugrave: '\u00f9', icirc: '\u00ee',
  aacute: '\u00e1', iacute: '\u00ed', oacute: '\u00f3', uacute: '\u00fa', ntilde: '\u00f1', iexcl: '\u00a1', iquest: '\u00bf',
};

/**
 * Removes <script>, <style> and <head> blocks. A loop rather than one lazy
 * regex: that rescans to the end of the input for every opener that has no
 * closer, which is quadratic on mail made of unclosed tags.
 */
function dropHiddenBlocks(html: string): string {
  const opener = /<(script|style|head)(?![a-z0-9-])/gi;
  const unclosed = new Set<string>();
  let out = '';
  let pos = 0;
  for (let m = opener.exec(html); m; m = opener.exec(html)) {
    const tag = m[1]!.toLowerCase();
    if (unclosed.has(tag)) continue;
    const closer = new RegExp(`</${tag}>`, 'gi');
    closer.lastIndex = opener.lastIndex;
    if (!closer.exec(html)) {
      // No closer from here on means none for any later opener either.
      unclosed.add(tag);
      continue;
    }
    out += html.slice(pos, m.index);
    pos = closer.lastIndex;
    opener.lastIndex = pos;
  }
  return out + html.slice(pos);
}

/** Very small HTML → text flattener for inbound mail that has no text part. */
export function htmlToText(html: string): string {
  return dropHiddenBlocks(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    // [^<>] rather than [^>]: each attempt stops at the next "<", so a run of unclosed tags stays linear.
    .replace(/<[^<>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (all, e: string) => {
      if (e[0] === '#') {
        const code = e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
      }
      return (Object.hasOwn(ENTITIES, e) ? ENTITIES[e] : ENTITIES[e.toLowerCase()]) ?? all;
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

/** Longest address SMTP can carry (RFC 5321 path limit). */
export const MAX_EMAIL_LENGTH = 254;

// The length check comes first, so an oversized value is refused before the
// rest of the pattern runs and can never be stored or used as a limiter key.
export const EMAIL_RE = /^(?=.{3,254}$)[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

export function normEmail(s: string | null | undefined): string {
  return (s ?? '').trim().toLowerCase();
}
