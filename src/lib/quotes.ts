// Email replies usually carry the whole previous conversation below the new
// text. In a ticket thread that history is already shown as earlier
// messages, so we fold it away behind "Show quoted text".

// "On <date>, <name> wrote:" in the languages we ship, plus Outlook's
// separator and header block.
const ATTRIBUTION = [
  /^On .{1,300}wrote:\s*$/,
  /^Am .{1,300}schrieb .{0,200}:\s*$/,
  /^Le .{1,300}a écrit\s*:\s*$/,
  /^El .{1,300}escribió\s*:\s*$/,
  /^-{2,}\s*(Original Message|Ursprüngliche Nachricht|Message d'origine|Mensaje original)\s*-{2,}\s*$/i,
];

function isOutlookHeader(lines: string[], i: number): boolean {
  if (!/^(From|Von|De):\s.+/.test(lines[i]!)) return false;
  // A real header block has Sent/Date and Subject lines right after From.
  const next = lines.slice(i + 1, i + 5).join('\n');
  return /^(Sent|Date|Gesendet|Envoyé|Enviado):/m.test(next) && /^(Subject|Betreff|Objet|Asunto):/m.test(next);
}

/** Splits a message into the new text and the quoted history (empty if none). */
export function splitQuoted(text: string): { main: string; quoted: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  // Where the trailing block of only "> quoted" (or blank) lines begins, found
  // in one pass from the end so a message of many ">" lines stays linear.
  let tail = lines.length;
  while (tail > 0) {
    const l = lines[tail - 1]!.trim();
    if (l && !l.startsWith('>')) break;
    tail--;
  }
  let cut = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (ATTRIBUTION.some((re) => re.test(line)) || isOutlookHeader(lines, i)) {
      cut = i;
      break;
    }
    // A trailing block where every remaining non-empty line is "> quoted".
    if (line.startsWith('>') && i >= tail) {
      cut = i;
      break;
    }
  }
  if (cut <= 0) return { main: text, quoted: '' };
  const main = lines.slice(0, cut).join('\n').trimEnd();
  // Nothing new above the quote: show everything rather than an empty message.
  if (!main.trim()) return { main: text, quoted: '' };
  return { main, quoted: lines.slice(cut).join('\n').trim() };
}
