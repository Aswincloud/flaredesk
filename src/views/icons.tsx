import { raw } from 'hono/html';
import { ICONS } from './icons-data';

export type IconName = keyof typeof ICONS;

/**
 * One inline SVG from the bundled Lucide set. Inline (not an <img> or sprite)
 * so it takes `currentColor` and needs no extra request; always decorative,
 * so the text next to it (or an sr-only label) carries the meaning.
 */
export function Icon({ name, size = 16, cls }: { name: IconName; size?: number; cls?: string }) {
  return raw(
    `<svg class="icon${cls ? ` ${cls}` : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`,
  );
}
