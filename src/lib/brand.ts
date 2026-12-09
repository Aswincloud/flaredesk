// Workspace branding for customer-facing pages (web form, portal, help
// center, surveys). The CSP forbids inline styles, so the accent colour is
// served as a tiny per-workspace stylesheet; the logo lives in R2.

/** Matches --accent in app.css. */
export const DEFAULT_ACCENT = '#c2410c';
export const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
export const MAX_LOGO_BYTES = 256 * 1024;

export function validColor(s: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(s);
}

/** Relative luminance (WCAG) of a #rrggbb colour. */
function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** White or near-black text, whichever contrasts more with the accent. */
export function textOn(hex: string): string {
  const l = luminance(hex);
  return (1.05 / (l + 0.05)) >= ((l + 0.05) / 0.05) ? '#ffffff' : '#111111';
}

export function brandCss(color: string | null | undefined): string {
  if (!color || !validColor(color)) return '/* default theme */\n';
  return `:root { --accent: ${color}; --accent-text: ${textOn(color)}; }\n`;
}

/** Sniff the real image type from magic bytes; never trust the upload's label. */
export function sniffImage(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

export interface Brand {
  slug: string;
  name: string;
  version: number;
  logo: boolean;
  color: boolean;
}

export function brandOf(w: { slug: string; name: string; brand_color?: string | null; brand_logo_key?: string | null; brand_version?: number | null }): Brand {
  return { slug: w.slug, name: w.name, version: w.brand_version ?? 0, logo: !!w.brand_logo_key, color: !!w.brand_color };
}
